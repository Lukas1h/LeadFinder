# Line chat v2

The texting lines chat with four friends and with each other so the numbers look
like ordinary people. Runs on imac-server (LaunchAgent `com.leadfinder.linechat`).
Full rules: docs/AGENT-GUIDE.md, "Line chat v2".

- Each line is a generic guy (`names`), named only when asked.
- Every model call sees only that thread's last 12 texts, plus recent opener
  context saved per thread (so "wdym, where at?" can be answered from the
  article summary/weather/fact; line ↔ line uses the pair). No tools.
- Friend openers: `openersPerDay` total (all lines, all friends), random times
  `openerStart`–`openerEnd` PT, ≥ 35 min apart; topic = Roseburg weather, a
  friendly local news story (Google News RSS + article summary/description,
  filtered to local events, sports, weather-adjacent news, openings, etc.) or
  a fun fact, rotating, never repeated. A line's first text to a friend other
  than `lukas` is the fixed intro.
- 2 texts from the same line to a friend without a reply to that line → that
  line stops texting that friend first (other lines keep going; a reply to that
  line clears it), and `/api/linechat/v1/flag` puts which line + friend in the
  activity feed, once per pause.
- Line ↔ line: `lineChatsPerDay` conversations, ≤ `lineChatMaxTexts` texts each.

```json
{
  "url": "https://gallery.lukashahn.art",
  "tokenFile": "~/.leadfinder-linechat/token",
  "goKeyFile": "~/.leadfinder-linechat/go-key",
  "model": "deepseek-v4.1-flash",
  "lines": ["+19168204640", "+19519059425", "+19718712900", "+19164077055"],
  "names": { "+19168204640": "Mike", "+19519059425": "Dave", "+19718712900": "Chris", "+19164077055": "Matt" },
  "contacts": ["+15414303372", "+15413750022", "+15417337873", "+15419002699"],
  "lukas": "+15414303372",
  "openersPerDay": 10,
  "lineChatsPerDay": 3,
  "lineChatMaxTexts": 6
}
```

```
node linechat.mjs --dry-run       # everything but sending
node linechat.mjs --once-opener   # one friend opener now, then exit
node linechat.mjs --once-opener --force --to +15414303372 --topic news
                                  # test send: bypass active/quiet checks, pick contact/topic
node --test "test/*.test.mjs"
```
