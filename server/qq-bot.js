import { writeAudit } from './audit.js'
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import mysql from 'mysql2/promise'
import { qqToken, qqRequest } from './qq-api.js'
import { taskInstructions } from './task-protocol.js'
import { recurrenceLabel } from './task-recurrence.js'
import { entryLabel, transferDirections, savingsInstructions, validateIncomeSavings, incomeAllocationLabel, expenseValues, batchInstructions, ledgerTimeNow, resolveEntryTime, resolveEntryDate, ledgerTimeInstructions } from './ledger-protocol.js'
import { confirmGroupBinding, getGroupBinding, qqOpenidPattern, requestGroupBinding } from './qq-group.js'

const appId = process.env.QQ_BOT_APP_ID?.trim()
const secret = process.env.QQ_BOT_CLIENT_SECRET?.trim()
const internalToken = process.env.QQ_BOT_INTERNAL_TOKEN || ''
const apiUrl = (process.env.COREC_API_URL || 'http://api:3001').replace(/\/$/, '')
if (!appId || !secret || internalToken.length < 32) throw new Error('Set QQ_BOT_APP_ID, QQ_BOT_CLIENT_SECRET and a QQ_BOT_INTERNAL_TOKEN of at least 32 characters.')

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'db', port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
  connectionLimit: 5, dateStrings: true,
})
const categories = ['餐饮', '交通', '娱乐', '购物', '居住', '其他']
const incomeCategories = ['工资', '奖金', '退款', '其他收入']
const hash = (value) => createHash('sha256').update(value).digest('hex')
const queues = new Map()
const recentGroupMessages = new Map()
const imageDomains = ['qpic.cn', 'qq.com', 'gtimg.cn', 'nt.qq.com.cn']
let socket
let heartbeat
let lastSequence = null
let sessionId = ''
let stopping = false

async function reply({ openid, groupOpenid }, messageId, content) {
  const target = groupOpenid ? `groups/${encodeURIComponent(groupOpenid)}` : `users/${encodeURIComponent(openid)}`
  await qqRequest(`/v2/${target}/messages`, {
    method: 'POST', body: JSON.stringify({ msg_type: 0, content: content.slice(0, 1900), msg_id: messageId, msg_seq: 1 }),
  })
}

async function bind(openid, code) {
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [codes] = await connection.execute(`
      SELECT c.user_id, c.group_id, g.name AS group_name FROM qq_bind_codes c
      JOIN group_members gm ON gm.user_id = c.user_id AND gm.group_id = c.group_id
      JOIN ledger_groups g ON g.id = c.group_id
      WHERE c.code_hash = ? AND c.expires_at > UTC_TIMESTAMP() FOR UPDATE
    `, [hash(code)])
    if (!codes.length) { await connection.rollback(); return null }
    const { user_id: userId, group_id: groupId, group_name: groupName } = codes[0]
    await connection.execute('DELETE FROM qq_bindings WHERE openid = ? OR user_id = ?', [openid, userId])
    await connection.execute('INSERT INTO qq_bindings (openid, user_id, group_id) VALUES (?, ?, ?)', [openid, userId, groupId])
    await connection.execute('DELETE FROM qq_bind_codes WHERE user_id = ?', [userId])
    await writeAudit(connection, { groupId, groupName, actorId: userId, category: 'binding', action: '绑定 QQ 私聊', source: 'qq-private' })
    await connection.commit()
    return groupName
  } catch (error) {
    await connection.rollback()
    throw error
  } finally { connection.release() }
}

async function getBinding(openid) {
  const [rows] = await pool.execute(`
    SELECT b.user_id, b.group_id, a.display_name, g.name AS group_name
    FROM qq_bindings b JOIN accounts a ON a.id = b.user_id
    JOIN ledger_groups g ON g.id = b.group_id
    JOIN group_members gm ON gm.user_id = b.user_id AND gm.group_id = b.group_id
    WHERE b.openid = ?
  `, [openid])
  return rows[0] || null
}

async function requireCurrentBinding({ openid, groupOpenid }, binding) {
  const current = groupOpenid ? await getGroupBinding(pool, groupOpenid, openid) : await getBinding(openid)
  if (!current || current.user_id !== binding.user_id || current.group_id !== binding.group_id) throw new Error('QQ 绑定已变更，请重新发送账单。')
}

async function getState({ openid, groupOpenid }, binding, recentOnly = false) {
  const groupStateAge = recentOnly ? '10 MINUTE' : '1 DAY'
  const [rows] = groupOpenid
    ? await pool.execute(`SELECT state FROM qq_group_members WHERE group_id = ? AND member_openid = ? AND user_id = ?
      AND state_updated_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${groupStateAge})`, [binding.group_id, openid, binding.user_id])
    : await pool.execute('SELECT state FROM qq_conversations WHERE openid = ? AND updated_at > DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 1 DAY)', [openid])
  if (!rows.length) return { messages: [] }
  const state = typeof rows[0].state === 'string' ? JSON.parse(rows[0].state) : rows[0].state
  return state && Array.isArray(state.messages) ? state : { messages: [] }
}

async function setState({ openid, groupOpenid }, binding, state) {
  if (groupOpenid) {
    await pool.execute(`UPDATE qq_group_members SET state = ?, state_updated_at = UTC_TIMESTAMP()
      WHERE group_id = ? AND member_openid = ? AND user_id = ?`, [JSON.stringify(state), binding.group_id, openid, binding.user_id])
    return
  }
  await pool.execute('INSERT INTO qq_conversations (openid, state) VALUES (?, ?) ON DUPLICATE KEY UPDATE state = VALUES(state), updated_at = CURRENT_TIMESTAMP', [openid, JSON.stringify(state)])
}

function isPrivateAddress(address) {
  if (address.startsWith('::ffff:')) return isPrivateAddress(address.slice(7))
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168))
  }
  const value = address.toLowerCase()
  return value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') || /^fe[89ab]/.test(value)
}

async function readImage(attachment) {
  let url
  try { url = new URL(attachment.url.startsWith('//') ? `https:${attachment.url}` : attachment.url) } catch { throw new Error('图片地址无效。') }
  const hostname = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !imageDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))) throw new Error('不支持的图片地址。')
  const addresses = await lookup(hostname, { all: true })
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) throw new Error('图片地址无效。')
  if (Number(attachment.size) > 4 * 1024 * 1024) throw new Error('图片不能超过 4 MB。')
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) })
  if (!response.ok) throw new Error('无法下载 QQ 图片。')
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > 4 * 1024 * 1024) throw new Error('图片不能超过 4 MB。')
    chunks.push(chunk)
  }
  if (!length) throw new Error('图片内容为空。')
  const content = Buffer.concat(chunks)
  const declaredMime = (response.headers.get('content-type') || attachment.content_type || '').split(';')[0].toLowerCase()
  const detectedMime = content.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
    ? 'image/jpeg'
    : content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      ? 'image/png'
      : (content.subarray(0, 6).toString('ascii') === 'GIF87a' || content.subarray(0, 6).toString('ascii') === 'GIF89a')
        ? 'image/gif'
        : content.subarray(0, 4).toString('ascii') === 'RIFF' && content.subarray(8, 12).toString('ascii') === 'WEBP'
          ? 'image/webp'
          : null
  const mime = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(declaredMime) ? declaredMime : detectedMime
  if (!mime || (detectedMime && mime !== detectedMime)) throw new Error('仅支持 JPEG、PNG、WebP 或 GIF 图片。')
  return `data:${mime};base64,${content.toString('base64')}`
}

async function corecRequest(binding, path, body, chat) {
  const headers = { 'Content-Type': 'application/json', 'X-CoRec-Bot-Token': internalToken, 'X-CoRec-Bot-User': String(binding.user_id) }
  if (chat.groupOpenid) {
    headers['X-CoRec-QQ-Group'] = chat.groupOpenid
    headers['X-CoRec-QQ-Member'] = chat.openid
  }
  const response = await fetch(`${apiUrl}/api/groups/${binding.group_id}/${path}`, {
    method: 'POST', headers,
    body: JSON.stringify(body), signal: AbortSignal.timeout(70000),
  })
  const data = await response.json().catch(() => ({}))
  if (response.status === 409 && data.code === 'POSSIBLE_DUPLICATE') return data
  if (!response.ok) throw new Error(data.error || `CoRec API error (${response.status})`)
  return data
}

function extractJson(content) {
  const start = content.indexOf('{')
  const end = content.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('模型返回格式无效，请重试。')
  try { return JSON.parse(content.slice(start, end + 1)) } catch { throw new Error('模型返回格式无效，请重试。') }
}

function validateExpense(value, binding, members, defaultNow = ledgerTimeNow()) {
  if (!value || typeof value !== 'object') return null
  if (!['expense', 'income', 'transfer'].includes(value.type)) throw new Error('请问这笔账单是收入、支出还是存款转账？')
  const amount = Number(value.amount)
  const date = resolveEntryDate(value.date, defaultNow.slice(0, 10))
  if (!Number.isFinite(amount) || amount < 0.01 || amount > 100000000) throw new Error('请提供有效金额。')
  if (value.type === 'transfer' && !Object.hasOwn(transferDirections,value.transferDirection)) throw new Error('请说明是活动账户转入存款，还是存款转回活动账户。')
  if (!(value.type === 'transfer' ? ['存款'] : value.type === 'income' ? incomeCategories : categories).includes(value.category)) throw new Error('请提供账单分类。')
  const payerId = members
    ? (members.find((member) => member.displayName === value.payerName) || members.find((member) => member.id === binding.user_id))?.id
    : binding.user_id
  if (!payerId) throw new Error('无法找到群组成员，请检查账号绑定。')
  const time = resolveEntryTime(value.time, defaultNow.slice(11))
  return { type: value.type, transferDirection: value.type === 'transfer' ? value.transferDirection : null, savingsAmount: validateIncomeSavings(value.type, amount, value.savingsAmount), amount, date, time, category: value.category, payerId,
    merchant: typeof value.merchant === 'string' && value.merchant.trim() ? value.merchant.trim().slice(0, 100) : value.category,
    productName: typeof value.productName === 'string' ? value.productName.trim().slice(0, 100) : '',
    note: typeof value.note === 'string' ? value.note.trim().slice(0, 250) : '' }
}

async function parseMessage(binding, messages, chat, automatic = false, reviewRecent = false, traceId = '') {
  const members = chat.groupOpenid ? null : (await pool.execute('SELECT a.id, a.display_name AS displayName FROM group_members gm JOIN accounts a ON a.id = gm.user_id WHERE gm.group_id = ?', [binding.group_id]))[0]
  const payerInstruction = members
    ? `群组成员：${members.map((member) => member.displayName).join('、')}。未指定付款人或收入归属时使用 ${binding.display_name}。`
    : '付款人或收入归属固定为发送者，不需要填写名字。'
  const now = ledgerTimeNow()
  const purpose = automatic
    ? '这是一条发在群里的普通消息。只有最新消息描述实际发生的收支、明确请求任务/提醒，或补充前文信息，才提取或追问。闲聊、报价、计划购买、无关图片或单独的数量返回 {"reply":"","expenses":[]}。不要把商品数量当成金额。'
    : '用户可能要求记账或任务提醒。按最新意图处理；图片默认记账。'
  const reviewInstruction = reviewRecent ? '用户本次@机器人，前面的群消息是此前收到但未处理的内容。请检查这些消息和当前消息，优先处理其中最近且明确的未完成账本查询、记账或任务请求；不要重复处理已有 assistant 回复确认已完成的账单。' : ''
  const system = `你是 CoRec 账本助手。当前香港时间 ${now}（UTC+8）。${payerInstruction}支出分类：${categories.join('、')}。收入分类：${incomeCategories.join('、')}。${purpose}${reviewInstruction}只返回 JSON：{"reply":"回复","intent":"expense、task、balance或ledger_query","expenses":[],"task":null,"taskAction":null,"ledgerQuery":null}。用户询问账本余额、还剩多少钱、账户里有多少，或查询今天收支时，返回 intent="balance"，expenses 为空数组；不要自己编造余额或账单数据，系统会返回实时账本数据。用户询问某段时间、分类或类型的账目统计时，返回 intent="ledger_query"，ledgerQuery={"startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","type":"expense或income","category":"有效分类或null"}。日期必须按当前香港日期精确换算；例如本月范围从本月1日到今天。问“花了多少”“消费”“支出”时type为expense，问收入时为income；未指定分类时category为null。只处理明确的账本查询，不得生成SQL或猜测结果；缺少必要信息时用reply追问且ledgerQuery为null。明确收支类型、实际金额、分类后，expenses 中每笔为 {"type":"expense、income或transfer","savingsAmount":数字,"amount":数字,"date":"YYYY-MM-DD或null","time":"HH:mm或null","category":"分类","merchant":"商家名或空","productName":"商品名或空","note":"备注","payerName":"成员名"}。缺少金额、类型或分类时在 reply 询问缺失信息，expenses 为空数组；不要猜测金额，未提日期默认今天。商家只写真正的商家名，消费描述放备注。不要声称已保存。${ledgerTimeInstructions()}${savingsInstructions()}${batchInstructions()}${taskInstructions(now)}`
  const sqlQueryInstructions = `对于只读账本统计问题，使用 intent="ledger_sql" 并生成 queries 数组，每项 {"sql":"单条 MySQL SELECT","purpose":"该查询的用途"}，最多5条；将最直接回答用户问题的查询排在前面。可读取的表只有 expenses，字段为 id, entry_type(expense/income/transfer), transfer_direction(to_savings/from_savings), date, transaction_time, merchant, product_name, note, category, amount_cents(分), income_savings_cents(分), payer(成员显示名)。金额使用 SUM(amount_cents)/100；统计只包含 expense 或 income 时要在 WHERE 中指定 entry_type。所有SQL必须 FROM expenses，指定具体字段，不得写SELECT *、JOIN、子查询、CTE、UNION、group_id或任何写操作；服务端会自动限制到当前账本、只读执行并限制结果行数。可为复杂问题生成多个独立SQL，随后系统会把结果交给你总结。日期按香港时间和用户问题精确换算。不支持的需求返回自然语言说明，不要假装查询成功。本段覆盖前文所有 ledger_query 输出格式及“不得生成SQL”的指示。`
  const recent = messages.slice(-8)
  const history = recent.map((message, index) => ({ ...message, content: message.content.slice(0, index === recent.length - 1 ? 3000 : 100) }))
  const lastImage = history.findLastIndex((message) => message.image)
  const imagePrompt = automatic ? '请判断图片是否含有账单。' : '请提取图片中的账单并记账。'
  const modelSystem = `${system.replace('expense、task、balance或ledger_query', 'expense、task、balance、ledger_query或ledger_sql').replace('不得生成SQL或猜测结果；', '不得猜测结果；')}\n${sqlQueryInstructions}`
  const input = [{ role: 'system', content: modelSystem }, ...history.map((message, index) => ({ role: message.role, content: message.content || imagePrompt, ...(index === lastImage ? { image: message.image } : {}) }))]
  let remaining = 4700 - system.length
  for (let index = input.length - 1; index > 0; index--) {
    input[index].content = input[index].content.slice(0, Math.max(0, Math.min(remaining, index === input.length - 1 ? 2400 : 100)))
    remaining -= input[index].content.length
  }
  async function askModel(inputMessages) {
    const startedAt = Date.now()
    const messagesWithIntentContract = inputMessages.map((message, index) => index === 0
      ? { ...message, content: `${message.content}\n最终 JSON 的 intent 必须遵从 CoRec 意图列表。任务说明不排除 balance、ledger_query 或 ledger_sql；自由统计查询请返回 ledger_sql 和 queries。` }
      : message)
    const data = await corecRequest(binding, 'llm/chat', { messages: messagesWithIntentContract }, chat)
    const text = data.output_text || (data.output ? data.output.flatMap((item) => item.content || []).filter((item) => typeof item.text === 'string').map((item) => item.text).join('\n') : '') || data.choices?.[0]?.message?.content
    if (typeof text !== 'string') throw new Error('模型没有返回文本。')
    const result = extractJson(text)
    console.info('QQ LLM response parsed.', { traceId, intent: result.intent || null, expenseCount: Array.isArray(result.expenses) ? result.expenses.length : Number(Boolean(result.expense)), queryCount: Array.isArray(result.queries) ? result.queries.length : 0, durationMs: Date.now() - startedAt })
    return result
  }
  let result = await askModel(input)
  if (!automatic && lastImage >= 0 && result.intent !== 'task' && !result.task && !result.taskAction && !result.expense && !result.expenses?.length && typeof result.reply === 'string' && !/[?？]|请(?:问|补充|提供|确认|告知|说明|填写)|能否|是否/.test(result.reply)) {
    result = await askModel([{ ...input[0], content: `${modelSystem} 不要只描述图片。信息齐全时必须返回 expenses 数组，信息不全时请具体追问。` }, ...input.slice(1)])
  }
  if (result.intent === 'task' || result.task || result.taskAction) return { reply: typeof result.reply === 'string' ? result.reply.trim() : '请补充任务时间和内容。', intent: 'task', task: result.task, taskAction: result.taskAction }
  if (result.intent === 'balance') return { reply: '', intent: 'balance', expenses: [] }
  if (result.intent === 'ledger_sql' && Array.isArray(result.queries)) {
    const omittedQueries = Math.max(0, result.queries.length - 5)
    if (omittedQueries) console.warn('QQ ledger query plan capped.', { generated: result.queries.length, omitted: omittedQueries })
    return { reply: '', intent: 'ledger_sql', queries: result.queries.slice(0, 5), omittedQueries, expenses: [] }
  }
  if (result.intent === 'ledger_query' && result.ledgerQuery) return { reply: '', intent: 'ledger_query', ledgerQuery: result.ledgerQuery, expenses: [] }
  if (looksLikeLedgerQuery(messages.at(-1)?.content || '')) {
    console.warn('QQ ledger query intent not recognized by model.', { intent: result.intent || null, hasLedgerQuery: Boolean(result.ledgerQuery) })
  }
  try {
    const expenses = expenseValues(result).map((value) => validateExpense(value, binding, members, now))
    return { reply: typeof result.reply === 'string' ? result.reply.trim() : automatic ? '' : '请补充账单信息。', expenses, expense: expenses.length === 1 ? expenses[0] : null }
  }
  catch (error) { return { reply: error.message, expense: null, expenses: [] } }
}

function summary(expense) {
  return `${expense.date}${expense.time ? ` ${expense.time}` : ''} · ${entryLabel(expense)} · ${expense.category} · ¥${Number(expense.amount).toFixed(2)}${expense.type === 'income' ? ` · ${incomeAllocationLabel(expense)}` : ''}${expense.productName ? ` · ${expense.productName}` : ''}${expense.merchant && expense.merchant !== expense.category ? ` · ${expense.merchant}` : ''}`
}

function looksLikeLedgerQuery(text) {
  return /余额|还剩|剩下多少|账上|账户里|(?:本月|这个月|上月|上个月|今年|去年|昨天|今天|最近\d+天).{0,16}(?:收入|支出|花|消费|购物|餐饮|交通|娱乐|居住|工资|奖金|退款)|(?:收入|支出|花|消费|购物|餐饮|交通|娱乐|居住|工资|奖金|退款).{0,16}(?:多少|几笔|统计|汇总)/.test(text)
}

function findImage(attachments) {
  if (!Array.isArray(attachments)) return undefined
  return attachments.find((item) => typeof item?.url === 'string' && (
    (typeof item.content_type === 'string' && /^image\//i.test(item.content_type)) || (item.width && item.height)
  ))
}

function classifyMessage(event, eventType) {
  let text = typeof event.content === 'string' ? event.content.trim().slice(0, 3000) : ''
  if (eventType === 'C2C_MESSAGE_CREATE') return { text, mode: /^\/?(?:余额|查余额|查询余额|今日收支)$/.test(text) ? 'balance' : 'direct' }

  const fullGroupMessage = eventType === 'GROUP_MESSAGE_CREATE'
  const mention = Array.isArray(event.mentions) ? event.mentions.find((member) => member?.is_you === true) : undefined
  if (mention?.member_openid) {
    text = text.replace(`<@${mention.member_openid}>`, '').replace(`<@!${mention.member_openid}>`, '').trim()
  } else if (!fullGroupMessage) {
    text = text.replace(/^<@!?[A-Za-z0-9_-]+>\s*/, '')
  }

  const command = /^\/?记账(?:\s+|[:：]\s*|$)/.exec(text)
  if (command) return { text: text.slice(command[0].length).trim(), mode: 'command' }
  if (/^\/?(?:余额|查余额|查询余额|今日收支)$/.test(text)) return { text, mode: 'balance' }
  if (!fullGroupMessage || mention) return { text, mode: 'direct' }
  if (/余额|还剩|剩下多少|账上|账户里|今天.{0,8}(?:收入|支出|花了|开销)|收支.{0,8}(?:多少|情况)|(?:本月|这个月|上月|上个月|今年|去年|昨天|今天|最近\d+天).{0,16}(?:收入|支出|花|消费|购物|餐饮|交通|娱乐|居住|工资|奖金|退款)|(?:收入|支出|花|消费|购物|餐饮|交通|娱乐|居住|工资|奖金|退款).{0,16}(?:多少|几笔|统计|汇总)/.test(text)) return { text, mode: 'interpret' }
  if (/提醒|待办|任务|定时|叫我|喊我|叫醒|每天|每日|每周|每星期|每月|每隔/.test(text)) return { text, mode: 'task' }
  if (/^(确认入账|取消入账|重新记账)$/.test(text)) return { text, mode: 'follow-up' }

  const normalized = text.normalize('NFKC')
  const hasMoney = /钱|金额|付款|支付|实付|收款|到账|退款|报销|支出|收入|花了|花费|单价|总价|存款|存钱|存入|取出|取钱|转入|转出|转账|人民币|¥\s*\d|[\d零一二两三四五六七八九十百千万]\s*(?:元|块)/.test(normalized)
  const hasQuantity = /数量|件数|份数|[\d几零一二两三四五六七八九十百千万]\s*(?:个|件|份|杯|瓶|盒|包|袋|箱|斤|公斤|克|升|张|套|单)/.test(normalized)
  if (hasMoney || hasQuantity || findImage(event.attachments)) return { text, mode: 'automatic' }
  return text ? { text, mode: 'continuation' } : null
}

async function handleMessage(chat, event, message) {
  const { openid, groupOpenid } = chat
  const { text, mode } = message
  const continuation = mode === 'continuation'
  const automatic = mode === 'automatic' || continuation
  let binding
  if (groupOpenid) {
    if (mode === 'direct' && text === '绑定') {
      const code = await requestGroupBinding(pool, groupOpenid, openid)
      return `请求码：${code}\n请在 CoRec 对应账本的「QQ 群聊绑定」中输入，有效期 10 分钟。`
    }
    if (mode === 'direct' && /^确认绑定(?:\s|$)/.test(text)) {
      const match = /^确认绑定\s+([A-Fa-f0-9]{16})$/.exec(text)
      const confirmed = match && await confirmGroupBinding(pool, groupOpenid, openid, match[1].toUpperCase())
      return confirmed ? '绑定成功。' : '无法确认绑定，请由发起绑定的成员在本群使用网页显示的有效确认码。'
    }
    if (mode === 'direct' && /^绑定\s/.test(text)) return '群聊绑定请只发送“绑定”，再到 CoRec 网页输入机器人给出的请求码。'
    binding = await getGroupBinding(pool, groupOpenid, openid)
    if (!binding && (automatic || mode === 'follow-up')) return
    if (!binding) return '请先加入对应的 CoRec 群组并完成绑定。加入后可 @机器人 发送“绑定”。'
  } else {
    const bindMatch = /^绑定\s+([A-Fa-f0-9]{16})$/.exec(text)
    if (bindMatch) {
      const groupName = await bind(openid, bindMatch[1].toUpperCase())
      return groupName ? `绑定成功，当前账本：${groupName}。` : '绑定码无效或已过期，请在 CoRec 群组面板重新生成。'
    }
    binding = await getBinding(openid)
    if (!binding) return '请先在 CoRec 群组面板生成绑定码，然后发送：绑定 绑定码'
  }
  console.info('QQ ledger binding resolved.', { traceId: message.traceId, groupId: binding.group_id, userId: binding.user_id, source: groupOpenid ? 'group' : 'private' })

  const balanceReply = async () => {
    await requireCurrentBinding(chat, binding)
    const data = await corecRequest(binding, 'balance', {}, chat)
    const totals = (type) => data.entries.filter((entry) => entry.type === type)
    const totalAmount = (entries) => entries.reduce((sum, entry) => sum + entry.amount, 0)
    const detail = (label, entries) => `${label}：¥${totalAmount(entries).toFixed(2)}${entries.length ? `\n${entries.map((entry) => `  ${entry.category} ¥${entry.amount.toFixed(2)}（${entry.count} 笔）`).join('\n')}` : '（0 笔）'}`
    return `账本余额${groupOpenid ? '' : `（${binding.group_name}）`}\n活动账户：¥${data.activityBalance.toFixed(2)}\n存款账户：¥${data.savingsBalance.toFixed(2)}\n\n${data.date} 今日收支\n${detail('收入', totals('income'))}\n${detail('支出', totals('expense'))}`
  }
  const ledgerQueryReply = async (queries, question, omittedQueries = 0) => {
    await requireCurrentBinding(chat, binding)
    console.info('QQ ledger query submitted.', { traceId: message.traceId, groupId: binding.group_id, queryCount: queries.length, omittedQueries })
    const data = await corecRequest(binding, 'ledger-query', { queries }, chat)
    console.info('QQ ledger query results received.', { traceId: message.traceId, groupId: binding.group_id, queryCount: data.results.length, rowCounts: data.results.map((result) => result.rows.length), truncatedQueries: data.results.filter((result) => result.truncated).length })
    const summaryStartedAt = Date.now()
    const answer = await corecRequest(binding, 'llm/chat', { messages: [
      { role: 'system', content: '你是 CoRec 账本分析助手。只根据提供的账本查询结果回答用户，不可推测或补造数字。金额字段若名为 amount_cents 或包含 cents，需除以100换算为元；没有结果就明确说明没有匹配记录。若部分查询因数量上限未执行，应明确说明结果可能不完整。回答简洁中文，不要提SQL、数据库或内部实现。' },
      { role: 'user', content: JSON.stringify({ question, omittedQueries, results: data.results }) },
    ] }, chat)
    const text = answer.output_text || (answer.output ? answer.output.flatMap((item) => item.content || []).filter((item) => typeof item.text === 'string').map((item) => item.text).join('\n') : '') || answer.choices?.[0]?.message?.content
    if (typeof text !== 'string' || !text.trim()) throw new Error('模型未能整理账本查询结果。')
    console.info('QQ ledger query answer summarized.', { traceId: message.traceId, groupId: binding.group_id, durationMs: Date.now() - summaryStartedAt })
    return text.trim().slice(0, 1800)
  }
  if (mode === 'balance') return balanceReply()

  const taskCommand = /^(完成|取消)任务\s*#?(\d+)$/.exec(text)
  if (taskCommand) {
    await requireCurrentBinding(chat, binding)
    const result = await corecRequest(binding, 'tasks/action', { id: Number(taskCommand[2]), status: taskCommand[1] === '完成' ? 'completed' : 'cancelled' }, chat)
    return `任务 #${result.task.id} 已${taskCommand[1]}。`
  }

  const state = await getState(chat, binding, continuation)
  const saveState = (value) => setState(chat, binding, value)
  if (state.intent === 'task') message.taskConversation = true
  const pending = state.pending
  const confirmsEntry = /^(确认|仍然入账)$/.test(text) || (groupOpenid && text === '确认入账')
  const cancelsEntry = /^(取消|取消入账)$/.test(text)
  const resetsEntry = text === '重新开始' || (groupOpenid && text === '重新记账')
  if (mode === 'automatic' && pending) return
  if (mode === 'task' && pending) return '有一批可能重复的账单等待处理，请先发送「确认入账」或「取消入账」，然后再安排任务。'
  if (continuation) {
    if (pending) {
      if (!confirmsEntry && !cancelsEntry && !resetsEntry) return
    } else if (state.messages.at(-1)?.role !== 'assistant') return
  }
  const savedReply = (expenses) => {
    const heading = `已将 ${expenses.length} 笔账单记入${groupOpenid ? '账本' : ` ${binding.group_name}`}。`
    return `${heading}\n${expenses.slice(0, 8).map(summary).join('\n')}${expenses.length > 8 ? '\n其余记录请到网页账本查看。' : ''}`
  }
  const duplicateReply = (title, duplicates) => {
    if (groupOpenid) return `${title}\n发送「确认入账」或「取消入账」。如果群里只接收 @ 消息，请先 @机器人。`
    const details = duplicates.slice(0, 5).map(summary).join('\n')
    return `${title}\n${details}\n回复“确认”继续，或回复“取消”。`
  }
  if (pending && (cancelsEntry || (groupOpenid && resetsEntry))) {
    await writeAudit(pool, { groupId: binding.group_id, actorId: binding.user_id, category: 'chat', action: '取消待确认账单', source: groupOpenid ? 'qq-group' : 'qq-private' })
    await saveState({ messages: [] })
    return '已取消这批账单。'
  }
  if (pending && confirmsEntry) {
    await requireCurrentBinding(chat, binding)
    const result = await corecRequest(binding, 'expenses', { expenses: pending.expenses || [pending.expense], confirmedDuplicateIds: pending.duplicateIds }, chat)
    if (result.duplicates) {
      pending.duplicateIds = result.duplicates.map((item) => item.id)
      await saveState(state)
      return duplicateReply('发现新的相似账单：', result.duplicates)
    }
    await saveState({ messages: [] })
    return savedReply(result.expenses)
  }
  if (pending) return groupOpenid ? duplicateReply('有一批可能重复的账单等待处理。', []) : '有一批可能重复的账单等待处理，请回复“确认”或“取消”。'
  if (resetsEntry || text === '取消' || (groupOpenid && text === '取消入账')) {
    if (mode === 'follow-up' && !state.messages.length) return
    await writeAudit(pool, { groupId: binding.group_id, actorId: binding.user_id, category: 'chat', action: '重置 QQ 记账对话', source: groupOpenid ? 'qq-group' : 'qq-private' })
    await saveState({ messages: [] })
    return '已清除本次待处理内容。'
  }
  if (mode === 'follow-up') return
  if (groupOpenid && confirmsEntry) return '没有等待确认的账单。'

  const imageAttachment = findImage(event.attachments)
  if (!text && !imageAttachment) return '请发送账单文字或图片。'
  const image = imageAttachment ? await readImage(imageAttachment) : undefined
  const previousMessages = image ? state.messages.map(({ image: _image, ...message }) => message) : state.messages
  const messages = [...previousMessages, ...(message.recentMessages || []), { role: 'user', content: text, ...(image ? { image } : {}) }].slice(-10)
  const result = await parseMessage(binding, messages, chat, automatic, Boolean(message.recentMessages?.length), message.traceId)
  if (result.intent === 'balance') return balanceReply()
  if (result.intent === 'ledger_sql') return ledgerQueryReply(result.queries, text, result.omittedQueries)
  if (result.intent === 'task') {
    message.taskConversation = true
    await requireCurrentBinding(chat, binding)
    if (result.taskAction) {
      const updated = await corecRequest(binding, 'tasks/action', result.taskAction, chat)
      await saveState({ messages: [] })
      return `任务 #${updated.task.id} 已${updated.task.status === 'completed' ? '完成' : '取消'}。`
    }
    if (result.task) {
      let data
      try {
        data = await corecRequest(binding, 'tasks', { ...result.task, requestId: hash(`task:${event.id}`) }, chat)
      } catch (error) {
        const answer = `任务还未创建：${error.message}\n请补充或修改任务信息后继续。`
        await saveState({ intent: 'task', messages: [...messages, { role:'assistant', content:answer }].slice(-10) })
        return answer
      }
      await saveState({ messages: [] })
      return `已创建任务 #${data.task.id}：${data.task.title}\n${recurrenceLabel(data.task.recurrence)}\n${data.task.dueAt ? new Date(data.task.dueAt).toLocaleString('zh-CN', { timeZone: 'Asia/Hong_Kong', hour12: false }) + '（香港时间）' : '未设置提醒时间'}\n${data.task.target === 'group' ? '将发送到本账本绑定的 QQ 群' : '将发送到你的 QQ 私聊'}；发送结果可在任务页面查看。`
    }
    await saveState({ intent: 'task', messages: [...messages, { role: 'assistant', content: result.reply }].slice(-10) })
    return result.reply
  }
  if (!result.expenses?.length) {
    if (automatic && !result.reply) return
    let answer = /[?？]|请(?:问|补充|提供|确认|告知|说明|填写)|能否|是否/.test(result.reply) ? result.reply : `${result.reply}\n请补充账单的收支类型、金额和分类。`
    if (groupOpenid) answer += '\n群内已开启全部消息接收时，10 分钟内直接回复即可继续；否则请 @机器人 回复。'
    await saveState({ messages: [...messages, { role: 'assistant', content: answer }].slice(-10) })
    return answer
  }
  await requireCurrentBinding(chat, binding)
  const saved = await corecRequest(binding, 'expenses', { expenses: result.expenses }, chat)
  if (saved.duplicates) {
    await saveState({ messages: [], pending: { expenses: result.expenses, duplicateIds: saved.duplicates.map((item) => item.id) } })
    return duplicateReply('发现可能重复的账单，这批尚未保存：', saved.duplicates)
  }
  await saveState({ messages: [] })
  return savedReply(saved.expenses)
}

async function processEvent(chat, event, message) {
  const startedAt = Date.now()
  const messageId = event.id
  const messageHash = hash(chat.groupOpenid ? `group:${chat.groupOpenid}:${messageId}` : messageId)
  try {
    await pool.execute('INSERT INTO qq_processed_messages (message_hash) VALUES (?)', [messageHash])
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      console.info('QQ duplicate message ignored.', { traceId: message.traceId, mode: message.mode })
      return
    }
    throw error
  }
  console.info('QQ message processing started.', { traceId: message.traceId, mode: message.mode, mentioned: message.mention, fullGroupMessage: message.fullGroupMessage })
  const recentKey = chat.groupOpenid ? `group:${chat.groupOpenid}:${chat.openid}` : null
  if (recentKey && message.mention) {
    const cutoff = Date.now() - 10 * 60 * 1000
    message.recentMessages = (recentGroupMessages.get(recentKey) || [])
      .filter((item) => item.createdAt >= cutoff)
      .map((item) => ({ role: 'user', content: item.content }))
  }
  let output
  try { output = await handleMessage(chat, event, message) } catch (error) {
    console.error('QQ message processing failed.', { traceId: message.traceId, mode: message.mode, error: error.message })
    if ((message.mode === 'automatic' || message.mode === 'continuation') && !message.taskConversation) return
    output = message.mode === 'task' || message.taskConversation ? `任务处理失败：${error.message || '请稍后重试。'}` : chat.groupOpenid ? '处理失败，请稍后重试。' : `处理失败：${error.message || '请稍后重试。'}`
  }
  if (recentKey && message.mention) recentGroupMessages.delete(recentKey)
  else if (recentKey && message.fullGroupMessage && !output && ['automatic', 'continuation'].includes(message.mode) && message.text) {
    const binding = await getGroupBinding(pool, chat.groupOpenid, chat.openid)
    if (binding) {
      const cutoff = Date.now() - 10 * 60 * 1000
      const pending = (recentGroupMessages.get(recentKey) || []).filter((item) => item.createdAt >= cutoff)
      pending.push({ content: message.text.slice(0, 1000), createdAt: Date.now() })
      recentGroupMessages.set(recentKey, pending.slice(-10))
    }
  }
  if (output) await reply(chat, messageId, output)
  console.info('QQ message processing finished.', { traceId: message.traceId, outcome: output ? 'replied' : 'ignored', replyLength: output?.length || 0, bufferedMessages: message.recentMessages?.length || 0, durationMs: Date.now() - startedAt })
}

function queueEvent(event, eventType) {
  const isGroup = eventType !== 'C2C_MESSAGE_CREATE'
  const groupOpenid = isGroup ? event?.group_openid : null
  const openid = isGroup ? event?.author?.member_openid : (event?.author?.user_openid || event?.author?.id)
  if (isGroup && event?.author?.bot === true) return
  if (isGroup && (typeof groupOpenid !== 'string' || !qqOpenidPattern.test(groupOpenid))) return
  if (typeof openid !== 'string' || !qqOpenidPattern.test(openid) || typeof event?.id !== 'string' || !event.id || event.id.length > 512) return
  const message = classifyMessage(event, eventType)
  if (!message) return
  message.traceId = hash(event.id).slice(0, 12)
  message.eventType = eventType
  message.mention = eventType === 'GROUP_AT_MESSAGE_CREATE' || (Array.isArray(event?.mentions) && event.mentions.some((member) => member?.is_you === true))
  message.fullGroupMessage = eventType === 'GROUP_MESSAGE_CREATE' && !message.mention
  console.info('QQ message received.', { traceId: message.traceId, eventType, mode: message.mode, mentioned: message.mention, hasAttachment: Boolean(findImage(event.attachments)) })

  const chat = { openid, groupOpenid }
  const key = groupOpenid ? `group:${groupOpenid}:${openid}` : openid
  const previous = queues.get(key) || Promise.resolve()
  const next = previous.then(() => processEvent(chat, event, message)).catch((error) => console.error('QQ event failed:', error.message))
  queues.set(key, next)
  next.finally(() => { if (queues.get(key) === next) queues.delete(key) })
}

async function connect() {
  const token = await qqToken()
  const gateway = await qqRequest('/gateway/bot')
  const url = new URL(gateway.url)
  if (url.protocol !== 'wss:' || !['api.bot.qq.com', 'api.sgroup.qq.com'].includes(url.hostname)) throw new Error('QQ gateway returned an invalid address.')
  socket = new WebSocket(url)
  let acknowledged = true
  let receivedFullGroupMessage = false
  socket.addEventListener('message', (event) => {
    let packet
    try { packet = JSON.parse(event.data) } catch { return }
    if (packet.s != null) lastSequence = packet.s
    if (packet.op === 10) {
      const interval = Number(packet.d?.heartbeat_interval)
      if (!Number.isFinite(interval) || interval < 1000) { socket.close(); return }
      clearInterval(heartbeat)
      heartbeat = setInterval(() => {
        if (!acknowledged) { socket.close(); return }
        acknowledged = false
        socket.send(JSON.stringify({ op: 1, d: lastSequence }))
      }, interval)
      socket.send(JSON.stringify(sessionId && lastSequence != null
        ? { op: 6, d: { token: `QQBot ${token}`, session_id: sessionId, seq: lastSequence } }
        : { op: 2, d: { token: `QQBot ${token}`, intents: 1 << 25, shard: [0, 1], properties: {} } }))
    } else if (packet.op === 11) acknowledged = true
    else if (packet.op === 7) socket.close()
    else if (packet.op === 9) { sessionId = ''; lastSequence = null; socket.close() }
    else if (packet.op === 0 && packet.t === 'READY') { sessionId = packet.d?.session_id || ''; console.log('QQ Bot connected.') }
    else if (packet.op === 0 && ['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE'].includes(packet.t)) {
      if (packet.t === 'GROUP_MESSAGE_CREATE' && !receivedFullGroupMessage) {
        receivedFullGroupMessage = true
        console.log('QQ full group message event received.')
      }
      queueEvent(packet.d, packet.t)
    }
  })
  await new Promise((resolve) => {
    socket.addEventListener('error', () => console.error('QQ gateway connection error.'))
    socket.addEventListener('close', (event) => {
      clearInterval(heartbeat)
      if ([4001, 4002, 4004, 4006, 4007, 4010, 4011, 4012, 4013, 4014, 4914, 4915].includes(event.code)) { sessionId = ''; lastSequence = null }
      console.log(`QQ gateway disconnected (${event.code}).`)
      resolve()
    }, { once: true })
  })
}

async function start() {
  const cleanup = async () => {
    try {
      await pool.execute('DELETE FROM qq_bind_codes WHERE expires_at <= UTC_TIMESTAMP()')
      await pool.execute('DELETE FROM qq_conversations WHERE updated_at < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 1 DAY)')
      await pool.execute('DELETE FROM qq_group_bind_requests WHERE expires_at <= UTC_TIMESTAMP()')
      await pool.execute('UPDATE qq_group_members SET state = NULL, state_updated_at = NULL WHERE state_updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)')
      await pool.execute('DELETE FROM qq_processed_messages WHERE created_at < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 7 DAY)')
    } catch (error) { console.error('QQ cleanup failed:', error.message) }
  }
  await cleanup()
  const cleanupTimer = setInterval(cleanup, 6 * 60 * 60 * 1000)
  while (!stopping) {
    try { await connect() } catch (error) { console.error('QQ gateway error:', error.message) }
    if (!stopping) await new Promise((resolve) => setTimeout(resolve, 5000))
  }
  clearInterval(cleanupTimer)
  await Promise.allSettled([...queues.values()])
  await pool.end()
}

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { stopping = true; socket?.close() })
await start()
