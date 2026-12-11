import parserModule from 'node-sql-parser'

const parser = new parserModule.Parser()
const columns = new Set([
  'id', 'entry_type', 'transfer_direction', 'date', 'transaction_time', 'merchant',
  'product_name', 'note', 'category', 'amount_cents', 'income_savings_cents', 'payer',
])
const aggregates = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'])
const functions = new Set([
  'ABS', 'CEIL', 'CEILING', 'COALESCE', 'CONCAT', 'DATE', 'DATE_FORMAT', 'DAY',
  'DAYOFMONTH', 'DAYOFWEEK', 'DAYOFYEAR', 'FLOOR', 'HOUR', 'IF', 'IFNULL',
  'LEFT', 'LENGTH', 'LOWER', 'LTRIM', 'MAX', 'MIN', 'MONTH', 'QUARTER',
  'REPLACE', 'RIGHT', 'ROUND', 'RTRIM', 'SUBSTRING', 'TRIM', 'UPPER', 'YEAR',
])
const binaryOperators = new Set([
  '=', '<>', '!=', '<', '<=', '>', '>=', '+', '-', '*', '/', '%', 'AND', 'OR',
  'LIKE', 'NOT LIKE', 'IN', 'NOT IN', 'IS', 'IS NOT', 'BETWEEN', 'NOT BETWEEN',
])

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function validateExpression(value, alias, aliases, allowStar = false) {
  if (value == null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) validateExpression(item, alias, aliases, allowStar)
    return
  }
  if (value.type) {
    switch (value.type) {
      case 'column_ref':
        assert((allowStar && value.column === '*') || columns.has(String(value.column).toLowerCase()) || aliases.has(String(value.column).toLowerCase()), 'SQL 引用了不允许读取的账本字段。')
        assert(!value.table || value.table === alias, 'SQL 包含无效的账本表别名。')
        return
      case 'number':
      case 'single_quote_string':
      case 'double_quote_string':
      case 'bool':
      case 'null':
        return
      case 'star':
        assert(allowStar, 'SQL 不允许使用 SELECT *，请指定字段。')
        return
      case 'binary_expr':
        assert(binaryOperators.has(String(value.operator).toUpperCase()), 'SQL 使用了不支持的运算符。')
        validateExpression(value.left, alias, aliases)
        validateExpression(value.right, alias, aliases)
        validateExpression(value.value, alias, aliases)
        return
      case 'unary_expr':
        assert(['+', '-', 'NOT', '!', '~'].includes(String(value.operator).toUpperCase()), 'SQL 使用了不支持的一元运算符。')
        validateExpression(value.expr, alias, aliases)
        return
      case 'aggr_func':
        assert(aggregates.has(String(value.name).toUpperCase()) && !value.over, 'SQL 使用了不支持的聚合函数。')
        validateExpression(value.args, alias, aliases, true)
        return
      case 'function': {
        const name = value.name?.name?.map((item) => item.value).join('.').toUpperCase()
        assert(functions.has(name), 'SQL 使用了不支持的函数。')
        validateExpression(value.args, alias, aliases)
        return
      }
      case 'expr_list':
        validateExpression(value.value, alias, aliases)
        return
      case 'case':
      case 'when':
        for (const [key, child] of Object.entries(value)) if (key !== 'type') validateExpression(child, alias, aliases)
        return
      case 'interval':
      case 'date':
        for (const [key, child] of Object.entries(value)) if (key !== 'type') validateExpression(child, alias, aliases)
        return
      default:
        throw new Error(`SQL 包含不支持的表达式：${value.type}`)
    }
  }
  for (const [key, child] of Object.entries(value)) {
    if (['tableList', 'columnList', 'parentheses'].includes(key)) continue
    validateExpression(child, alias, aliases, allowStar)
  }
}

function validateSelect(ast) {
  assert(ast && ast.type === 'select', '只允许只读 SELECT 查询。')
  assert(!ast.with && !ast.locking_read && !ast.window, '不支持 CTE、锁定查询或窗口函数。')
  assert(Array.isArray(ast.from) && ast.from.length === 1, '查询必须只读取 expenses 表。')
  const source = ast.from[0]
  assert(source.table?.toLowerCase() === 'expenses' && source.db == null && !source.expr, '查询只能读取 expenses 表。')
  const alias = source.as || 'expenses'
  assert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias), 'SQL 表别名无效。')
  assert(Array.isArray(ast.columns) && ast.columns.length > 0, 'SQL 必须选择指定字段。')
  assert(!ast.into?.position && !ast.union, '不支持写入或联合查询。')
  const aliases = new Set(ast.columns.map((column) => column.as).filter(Boolean).map((value) => String(value).toLowerCase()))
  for (const column of ast.columns) {
    assert(column.expr?.type !== 'column_ref' || column.expr.column !== '*', 'SQL 不允许使用 SELECT *，请指定字段。')
    validateExpression(column.expr, alias, aliases)
  }
  validateExpression(ast.where, alias, aliases)
  validateExpression(ast.groupby, alias, aliases)
  validateExpression(ast.having, alias, aliases)
  for (const order of ast.orderby || []) {
    assert(['ASC', 'DESC'].includes(String(order.type || 'ASC').toUpperCase()), 'SQL 排序方向无效。')
    validateExpression(order.expr, alias, aliases)
  }
  if (ast.limit) {
    validateExpression(ast.limit, alias, aliases)
    const values = ast.limit.value || []
    assert(values.every((item) => item.type === 'number' && Number(item.value) >= 0), 'LIMIT 必须是非负整数。')
  }
  source.expr = {
    ast: parser.astify('SELECT * FROM expenses WHERE group_id = ?', { database: 'MySQL' }),
    parentheses: true,
  }
  delete source.table
  delete source.db
  source.as = alias
  const bounded = parser.astify('SELECT * FROM (SELECT 1) AS ledger_result LIMIT 51', { database: 'MySQL' })
  bounded.from[0].expr.ast = ast
  return parser.sqlify(bounded, { database: 'MySQL' })
}

export function prepareLedgerQueries(queries) {
  assert(Array.isArray(queries) && queries.length > 0 && queries.length <= 5, '每次最多执行 5 条账本查询。')
  return queries.map((item) => {
    assert(item && typeof item.sql === 'string' && item.sql.length <= 2000, 'SQL 内容无效或过长。')
    const statements = parser.astify(item.sql, { database: 'MySQL' })
    assert(Array.isArray(statements) ? statements.length === 1 : true, '每条查询只能包含一条 SELECT。')
    return { sql: validateSelect(Array.isArray(statements) ? statements[0] : statements), purpose: String(item.purpose || '').slice(0, 160) }
  })
}

export async function runLedgerQueries(pool, groupId, queries) {
  const prepared = prepareLedgerQueries(queries)
  const connection = await pool.getConnection()
  try {
    await connection.query('SET SESSION max_execution_time = 3000')
    await connection.query('SET TRANSACTION READ ONLY')
    await connection.beginTransaction()
    const results = []
    for (const [index, query] of prepared.entries()) {
      const startedAt = Date.now()
      console.info('Ledger SQL executing.', { groupId, query: index + 1, purpose: query.purpose, sql: query.sql })
      const [rows] = await connection.execute(query.sql, [groupId])
      const truncated = rows.length > 50
      console.info('Ledger SQL completed.', { groupId, query: index + 1, rowCount: Math.min(rows.length, 50), truncated, durationMs: Date.now() - startedAt })
      results.push({ purpose: query.purpose, truncated, rows: rows.slice(0, 50).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'bigint' ? value.toString() : value]))) })
    }
    await connection.commit()
    return results
  } catch (error) {
    await connection.rollback().catch(() => {})
    throw error
  } finally {
    await connection.query('SET SESSION max_execution_time = 0').catch(() => {})
    connection.release()
  }
}
