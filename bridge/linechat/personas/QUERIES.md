# Ready-made LeadFinder queries (use these first; adapt the dates)

Times are UTC in the DB; "today"/"this week" below are Pacific. To find anything
else in LEADFINDER-GUIDE.md: `grep -n '^#' LEADFINDER-GUIDE.md` lists its
sections, then `sed -n 'A,Bp'` the one you need. Don't read the whole guide.

```sql
-- Texting lines: status
select label, phone, market_key, auto_send, paused_reason, daily_cap,
       last_seen_info->>'phoneConnected' as phone_connected, last_seen_at
from imessage_lines order by label;

-- Cold texts sent per line, today (Pacific)
select l.label, count(*) sent
from imessage_outbox o join imessage_lines l on l.id = o.line_id
where o.kind = 'auto_cold' and o.status = 'sent'
  and (o.sent_at at time zone 'America/Los_Angeles')::date = (now() at time zone 'America/Los_Angeles')::date
group by 1;

-- Cold texts per line per day, last 7 days
select l.label, (o.sent_at at time zone 'America/Los_Angeles')::date d, count(*)
from imessage_outbox o join imessage_lines l on l.id = o.line_id
where o.kind = 'auto_cold' and o.status = 'sent' and o.sent_at > now() - interval '7 days'
group by 1, 2 order by 2, 1;

-- Agent replies per line, last 7 days (texts from agents, not Lukas)
select l.label, count(*) texts, count(distinct m.agent_id) agents
from imessage_messages m join imessage_lines l on l.id = m.line_id
where m.direction = 'in' and m.agent_id is not null and m.created_at > now() - interval '7 days'
group by 1;

-- Latest agent replies
select l.label, a.name, left(m.body, 120) body, m.sent_at
from imessage_messages m join imessage_lines l on l.id = m.line_id join agents a on a.id = m.agent_id
where m.direction = 'in' order by m.sent_at desc limit 10;

-- Warm-up texts (scheduled friendly texts) still pending
select l.label, count(*) from imessage_outbox o join imessage_lines l on l.id = o.line_id
where o.kind = 'warmup' and o.status = 'pending' group by 1;

-- This week's outreach overall (Mon–Sun, Pacific)
select count(*) filter (where direction='outbound' and channel='text') texts,
       count(distinct agent_id) filter (where direction='inbound') agents_replied
from agent_interactions
where (occurred_at at time zone 'America/Los_Angeles')::date >= date_trunc('week', now() at time zone 'America/Los_Angeles');

-- Open jobs with totals
select coalesce(l.address, b.address) address, b.job_date, b.shot_at,
       (select sum(amount) from booking_line_items li where li.booking_id = b.id) total
from bookings b left join listings l on l.id = b.listing_id
where b.completed_at is null order by b.job_date nulls last limit 20;

-- Booked revenue by month (line items on jobs)
select to_char(b.job_date, 'YYYY-MM') m, count(distinct b.id) jobs, sum(li.amount) revenue
from bookings b join booking_line_items li on li.booking_id = b.id
where b.job_date is not null group by 1 order by 1 desc limit 6;

-- Agents by relationship status
select relationship_status, count(*) from agents group by 1 order by 2 desc;
```
