import { ledgerTimeNow } from './ledger-protocol.js'
import { getAccountBalances } from './ledger.js'

const reportTime = process.env.QQ_DAILY_REPORT_TIME?.trim() || '23:00'
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(reportTime)) throw new Error('QQ_DAILY_REPORT_TIME must use HH:mm, for example 23:00.')

export async function ensureDailyReportSchema(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS qq_daily_reports (
    group_id INT UNSIGNED NOT NULL, report_date DATE NOT NULL,
    status ENUM('pending','sending','sent') NOT NULL DEFAULT 'pending',
    attempts INT UNSIGNED NOT NULL DEFAULT 0, retry_after DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    claimed_at DATETIME NULL, sent_at DATETIME NULL, last_error VARCHAR(500) NULL,
    PRIMARY KEY (group_id, report_date), INDEX daily_report_pending_idx (status, retry_after),
    FOREIGN KEY (group_id) REFERENCES ledger_groups(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
}

const money = (cents) => `¥${(Number(cents) / 100).toFixed(2)}`

async function reportContent(pool, groupId, date) {
  const [rows] = await pool.execute(`SELECT entry_type, category, COUNT(*) AS count, SUM(amount_cents) AS cents
    FROM expenses WHERE group_id = ? AND date = ? AND entry_type IN ('income','expense')
    GROUP BY entry_type, category ORDER BY entry_type, category`, [groupId, date])
  const income = rows.filter((row) => row.entry_type === 'income')
  const expenses = rows.filter((row) => row.entry_type === 'expense')
  const total = (items) => items.reduce((sum, row) => sum + Number(row.cents), 0)
  const detail = (title, items) => `${title}：${money(total(items))}（${items.reduce((sum, row) => sum + Number(row.count), 0)} 笔）${items.length ? `\n${items.map((row) => `  ${row.category} ${money(row.cents)}（${row.count} 笔）`).join('\n')}` : ''}`
  const balances = await getAccountBalances(pool, groupId)
  return `CoRec 每日收支汇报（${date}）\n${detail('收入', income)}\n${detail('支出', expenses)}\n今日结余：${money(total(income) - total(expenses))}\n活动账户余额：${money(balances.activityCents)}\n存款账户余额：${money(balances.savingsCents)}`
}

async function sendDailyReport(pool, send, groupId, reportDate, groupOpenid) {
  const [claim] = await pool.execute(`UPDATE qq_daily_reports SET status='sending', attempts=attempts+1,
      claimed_at=UTC_TIMESTAMP() WHERE group_id=? AND report_date=?
      AND ((status='pending' AND retry_after<=UTC_TIMESTAMP()) OR (status='sending' AND claimed_at<DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 MINUTE)))`,
  [groupId, reportDate])
  if (!claim.affectedRows) return
  try {
    const [[binding]] = await pool.execute('SELECT group_openid FROM qq_group_links WHERE group_id=?', [groupId])
    if (!binding || binding.group_openid !== groupOpenid) {
      await pool.execute("UPDATE qq_daily_reports SET status='pending',claimed_at=NULL WHERE group_id=? AND report_date=?", [groupId, reportDate])
      return
    }
    await send(groupOpenid, await reportContent(pool, groupId, reportDate))
    await pool.execute("UPDATE qq_daily_reports SET status='sent',sent_at=UTC_TIMESTAMP(),claimed_at=NULL,last_error=NULL WHERE group_id=? AND report_date=?", [groupId, reportDate])
  } catch (error) {
    await pool.execute(`UPDATE qq_daily_reports SET status='pending',retry_after=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 5 MINUTE),
      claimed_at=NULL,last_error=? WHERE group_id=? AND report_date=?`, [String(error.message || error).slice(0, 500), groupId, reportDate])
    console.error(`Daily QQ report failed for group ${groupId}:`, error.message)
  }
}

export function startDailyReportWorker(pool, send) {
  let stopped = false
  let running = false
  const tick = async () => {
    if (stopped || running) return
    const now = ledgerTimeNow()
    if (now.slice(11) < reportTime) return
    running = true
    try {
      const date = now.slice(0, 10)
      const [groups] = await pool.execute(`SELECT group_id, group_openid FROM qq_group_links`)
      for (const group of groups) {
        if (stopped) break
        await pool.execute("INSERT IGNORE INTO qq_daily_reports (group_id, report_date) VALUES (?, ?)", [group.group_id, date])
        await sendDailyReport(pool, send, group.group_id, date, group.group_openid)
      }
    } catch (error) {
      console.error('Daily QQ report worker failed:', error.message)
    } finally { running = false }
  }
  const timer = setInterval(tick, 30000)
  tick()
  return async () => { stopped = true; clearInterval(timer); while (running) await new Promise((resolve) => setTimeout(resolve, 25)) }
}
