# Inbox + automated outreach — data layer

Files: `LeadFinder/API/InboxModels.swift`, `LeadFinder/API/APIClient+Inbox.swift`,
`LeadFinder/Store/InboxStore.swift`, `LeadFinder/Store/AutoOutreachStore.swift`,
`LeadFinder/Store/ConversationRouter.swift`.
No view files were touched; `./generate.sh` has been run. Build: `** BUILD SUCCEEDED **`
(iOS simulator; the Mac target builds too).

Dates are ISO-8601 strings, like the rest of the app. Parse with
`DateFormatting.parse(...)`; it reads both with and without fractional seconds.
Server enums are plain `String` properties so unknown values decode; read the
`phase` / boolean helpers rather than comparing raw strings where possible.

## API (`APIClient`, all `async throws`)

- `autoOutreach(market: String) -> AutoOutreachStatus` — one market's panel; `line == nil` means the market isn't automated.
- `setAutoSend(lineId: String, on: Bool)` — the automatic-texting switch (sends nothing itself).
- `resumeAutoOutreach(lineId: String)` — clears a server pause; leaves the switch alone.
- `inbox(line: String? = nil) -> InboxConversations` — both inbox lists, optionally one line.
- `inboxThread(line: String, handle: String, before: String? = nil) -> InboxThread` — oldest → newest, at most 100; `before` = a bubble's `sentAt` to page back. Handle is percent-encoded (the `+` matters).
- `sendInboxText(line: String, handle: String, text: String)` — queues a text; the line's Mac bridge sends it in ~10 s.
- `markInboxSeen(line: String, handle: String)` — clears a conversation's unread count.

## `AutoOutreachStatus` (one market)

- `line: Line?`, `sentToday: Int`, `cap: Int?`, `state: String`, `nextSendAt: String?`, `nextWindowStart: String?`, `queue: [QueueEntry]`.
- `phase: State?` — `.off`, `.paused`, `.outsideWindow`, `.capReached`, `.waitingGap`, `.due`; nil for a state this build doesn't know.
- `isAutomated: Bool` — a line exists.
- `progress: Double?` — `sentToday / cap`, 0...1, nil without a cap.
- `sentLine: String` — "12 of 15 sent today".
- `statusLine(now: Date = .init()) -> String` — "Next text in 2:41", "Sending tomorrow at 9:00 AM", "Sending Monday at 9:00 AM", "Paused: Bridge offline", "Done for today — 15 of 15 sent today", "Automatic texting is off".
- `Line`: `id`, `phone`, `label`, `autoSend`, `pausedReason`, `online`, `lastSeenAt`, `displayName`.
- `QueueEntry` (Identifiable by listing or agent): `kind` ("listing" / "new_agent"), `agentId`, `agentName`, `phone`, `listingId`, `address`, `city`, `price`, `photo`, `badge` ("Photo"/"Video"/"Backup"/"Near shoot"/"New agent"), `score`; helpers `isNewAgent`, `displayName`, `addressLine`, `priceLine`.

## `InboxConversations`

- `cold: Cold` — `count` (all cold conversations) and `recent` (newest 50 `ColdConversation`).
- `conversations: [Conversation]` — newest first.
- `totalUnread: Int` — sum of `unread`, for the tab badge.
- `Conversation` (Identifiable): `lineId`, `linePhone`, `handle`, `agentId`, `agentName`, `lastAt`, `lastBody`, `lastDirection` ("in"/"out"), `unread`; helpers `displayName`, `preview`, `sentLast`, `lastDate`.
- `ColdConversation` (Identifiable): `lineId`, `linePhone`, `handle`, `agentId`, `agentName`, `lastSentAt`, `lastBody`; helpers `displayName`, `preview`, `lastDate`.
- `formattedHandle(_:) -> String` — "+15551234567" → "(555) 123-4567"; emails unchanged.

## `InboxThread` / `ThreadBubble`

- `InboxThread`: `lineId`, `linePhone`, `handle`, `messages: [ThreadBubble]`, `agent: ThreadAgent?`, `hasPending: Bool`.
- `ThreadBubble` (Identifiable): `id`, `direction` ("in"/"out"), `body`, `sentAt`, `deliveredAt`, `error`, `hasAttachments`, `pending`, `status?` ("pending"/"sending"/"failed"), `sendError?`, `sentBy?` (`SentBy.kind` "auto"/"inbox", `template`, `variant`, `isAuto`); helpers `isInbound`, `isWaiting`, `didFail`, `sentDate`, `displayBody`; `ThreadBubble.optimistic(_:)`.
- `ThreadAgent`: `id`, `name`, `brokerage`, `relationshipStatus`, `displayName`.

## `AutoOutreachStore` (@MainActor @Observable)

- `statuses: [String: AutoOutreachStatus]`, `market: String?`, `isLoading`, `errors: [String: String]`.
- `status(for: String)`, `status`, `line`, `isAutomated`, `progress`, `sentLine`, `queue`, `statusLine(now:)`, `error` — all for the current `market`.
- `refresh(market: String) async` — keeps the last good panel while loading/failing.
- `setAutoSend(on: Bool) async -> Bool` — flips optimistically, refreshes; false + `error` on failure.
- `resume() async -> Bool` — same, for the paused banner.
- `startPolling(market: String? = nil)` / `stopPolling()` — every 30 s; call on appear/disappear.

## `InboxStore` (@MainActor @Observable)

- `conversations: InboxConversations?`, `isLoading`, `error`; `totalUnread` (badge), `hasPendingBubble`.
- `thread: InboxThread?`, `isThreadLoading`, `threadError`, `isSending`.
- `refresh() async` — list + open thread; overlapping calls dropped.
- `thread(line:handle:) async -> InboxThread?` — opens and holds a conversation.
- `closeThread()` — forget the open thread (on disappear).
- `send(text:) async -> Bool` — optimistic pending bubble, then refresh; false + `threadError` on failure. Clears the bubble again on failure.
- `markSeen() async` — the open conversation; `markSeen(line:handle:)` for an explicit one. Zeroes the local unread too.
- `startPolling()` / `stopPolling()` — every 10 s, every 2.5 s while `hasPendingBubble`.

## Notes for the view author

- A cold conversation's row is the only way to open one of those threads; `ColdConversation.lineId` is present for that.
- `InboxStore.send` takes the trimmed text; empty input is a no-op returning false.
- Polling is not started automatically: call `startPolling` in `.task`/`onAppear` and `stopPolling` in `onDisappear` (plus `refresh()` first).
- `AutoOutreachStore.setAutoSend`/`resume` target the last refreshed `market`; call `refresh(market:)` before showing the panel.

---

# Reply automation (second pass)

Server API: `exports/auto-outreach/worker-replies.md`. Everything below is new
since the notes above; the older fields and calls are unchanged.

## API (`APIClient`, all `async throws`)

- `sendInboxQuickAction(line:handle:presetId:email:) -> InboxQuickActionSend` —
  POST `inbox/quick-action`. **An email action sends real email:** call it only
  from the confirm button. `presetId` must be one of the thread's
  `replyTools.quickActions`; `email` overrides the address on file (email
  actions only).
  `InboxQuickActionSend`: `ok`, `kind` (raw, read `phase`), `outboxId?`, `note?`,
  `phase: Kind?` (`.text`, `.email`, `.portfolioLink`), `didSendEmail`.
- `conversationRoute(phone:) -> ConversationRoute?` — GET `inbox?phone=`.
  Nil when no bridge line has texted the number (server's `lineId: null`).
  The `+` is percent-encoded (uses the same helper as `inboxThread`).
- `sendInboxText(line:handle:text:attachments:)` — now takes optional
  `[UploadAttachment]`. Text is still required when files are attached.

## Models

- `InboxThread.replyTools: ThreadReplyTools?` (nil from an older server) plus
  `quickActions` and `suggestion` shortcuts on the thread.
- `ThreadReplyTools`: `sendId: String?`, `quickActions: [ThreadQuickAction]`
  (a missing array decodes as `[]`), `suggestion: ThreadReplySuggestion?`.
- `ThreadQuickAction` (Identifiable by `presetId`): `name`, `channel`
  ("sms"/"email", helpers `isText`/`isEmail`), `text`, `subject?`,
  `attachments` (filenames), `usesPortfolioLink`, `isPortfolioLink`.
- `ThreadReplySuggestion`: `intent` ("yes"/"email", helpers `isYes`/`isEmail`),
  `label?`, `action?` (`kind` "portfolio_link"/"quick_action", `presetId?`,
  `email?`); `resolvedPresetId(in:)` gives the preset to send — the
  `isPortfolioLink` action's id for a yes, the action's own id for an email.
  Nil means don't show the button (e.g. no portfolio-link action in the thread).
- `Conversation`: `relationshipStatus?`, `lastInboundIntent?`, `isDeclined`.
  `ColdConversation`: `relationshipStatus?`.
- `ConversationRoute`: `lineId?`, `linePhone?`, `handle?`, `isKnown`.
- `UploadAttachment`: `name`, `contentType?` (omitted when nil), base64 `data`,
  `decodedSize`. `ThreadBubble.optimistic` takes `hasAttachments:`.

## `InboxStore` additions

- `send(text:attachments:)` — `attachments` defaults to `[]`; the pending bubble
  gets `hasAttachments`. Resize files with `ConversationRouter.prepareAttachments`
  first.
- `sendQuickAction(presetId:email:) async -> Bool` — the open thread; refreshes
  afterwards. `isSendingQuickAction` for the spinner, `lastQuickAction` holds the
  server's answer (`note`, `outboxId`, `kind`).

## `ConversationRouter` (@MainActor)

- `static func route(for phone: String) async -> ConversationRoute?` — 2.5 s
  timeout race (as `MessageComposer.market(for:)`), nil on no answer/no match.
  Cached in memory: hits 5 min, misses 30 s (a miss can become a hit once a text
  is sent). Keys on the last ten digits, like `MessageComposer`.
- `remember(_:for:)` — seed the cache after a send; `clearCache()` — forget all.
- `static func prepareAttachments(_ items: [MessageComposer.Attachment]) -> [UploadAttachment]?`
  — keeps the decoded total ≤ 3 MB (Vercel's body limit, with base64 overhead):
  photos (anything conforming to `public.image`, so JPEG/PNG/HEIC) are
  re-encoded as JPEG, long side ≤ 2048 px, lowering quality then size until they
  fit the share the other files leave; PDFs/vCards pass through untouched. Nil
  means the set can't be sent — say so instead of posting.

## Compose sheet (`MessageComposer` call sites)

Call `ConversationRouter.route(for:)` before presenting a text to an agent: when
it returns a route, send from that line instead of the phone — i.e.
`if let lineId = route.lineId, let handle = route.handle { await store.thread(line: lineId, handle: handle); await store.send(text: body) }`,
not `MessageComposer`. When it returns nil, the phone's own composer is still
right. The route is also what `remember` wants after a send.

