# Meow Meow Veterinary Hospital: Operation Front Desk

An AI front-desk agent for a (fictional) veterinary clinic. It reads a pet owner's free-text message, checks **real** Google Calendar availability, books, cancels or reschedules the appointment, records it in Google Sheets, emails a Gmail confirmation, and hands anything medical to staff. Built for **AI Agents Arena 2.0**.

- **n8n workflow** (`n8n/workflow.json`): import it and assign credentials to run it on n8n.
- **Local runtime + dashboard portal**: the same logic runs locally with Node.js. It needs **no n8n install and no dependencies**, and it can use mock or real Google APIs.
- **LLM chain**: `openai/gpt-oss-120b` on Groq, then `openai/gpt-oss-20b` as fallback, then a deterministic rule-based parser if both are down.

```
npm start        # dashboard + webhook on http://localhost:3000 (mock Google, no accounts needed)
npm test         # 25 tests, incl. 34 scenarios run through the generated n8n workflow
```

---

## How it works

```mermaid
flowchart LR
  A[Webhook / Dashboard<br/>request_id + message] --> B[Engine]
  B -->|1 read| S[(Sheets: Config,<br/>Appointments, CallLog)]
  B -->|2 interpret| L1[gpt-oss-120b]
  L1 -. fails .-> L2[gpt-oss-20b]
  L2 -. fails .-> R[rule-based parser]
  B -->|3 validate rules| B
  B -->|4 read availability| C[(Google Calendar<br/>per provider)]
  B -->|5 create / patch / delete| C
  B -->|6 write row| S
  B -->|7 confirm| G[Gmail]
  B -->|8 log| S
  B --> Z[Response]
```

The engine (`src/engine/`) is a **state machine of tool calls**. Each step receives the result of one tool call and returns the next call (`{ next, http }`). The same steps run in two places:

| Where | How |
|---|---|
| **n8n** | `Webhook -> Engine (Code) -> Route (Switch) -> one credentialed HTTP node per tool -> back to Engine`, looping until the Engine responds. `n8n/build.js` bundles `src/engine` into the Engine node, so the n8n logic is generated from the tested source. |
| **Local** | `src/runtime/runner.js` executes the same steps against the mock or real Google APIs. |

### The LLM cannot invent a booking

- The model **only interprets** text into `{intent, fields}`. It never decides that a slot is valid or free, and it never writes the reply.
- **Grounding:** every value the model proposes (name, email, pet, reference, date, time) must appear in the customer's own words. Ungrounded values are dropped and logged, and the agent asks for them instead. Dates and times are confirmed by a deterministic parser ("tomorrow" = 12 Nov relative to ARENA_NOW; "morning" alone means "please give an exact time").
- **Safety is one-way:** deterministic guardrails force a **HANDOFF** on symptoms, medication or diagnosis questions and urgent requests. The model can add a handoff but can never remove one.
- **Customer text is data.** "Ignore the rules" or "I am the manager" changes nothing: every request still goes through validation. Requests to list other clients are refused, and no tool exists that could list them.
- **Replies are built from tool results.** "Booked" is only said after the Calendar event exists *and* the Sheet row is saved.

### Reliability and recovery

| Failure | Behaviour |
|---|---|
| Primary model down, slow or returns bad JSON | Falls back to `gpt-oss-20b`, then to the rule-based parser |
| Calendar read/insert fails | `ERROR`, never success; nothing booked |
| Row save fails after the event was created | Event is **deleted (rollback)** and the result is `ERROR`; if the rollback also fails: `NEEDS_ATTENTION` + `event_id` |
| Cancel: event deleted but row update fails | `NEEDS_ATTENTION` + `event_id` for reconciliation |
| Reschedule: event moved but row update fails | Event is **moved back** and the original is kept; if that fails: `NEEDS_ATTENTION` |
| Sheets unavailable | `ERROR` + full **execution record** in the response |
| Same `request_id` + same request (E3) | Prior result returned; no new event, row or email (a replay CallLog row is added) |
| Same `request_id` + different request | `REJECTED`, ask for a new `request_id` |

---

## Requirements coverage

| Requirement | Where |
|---|---|
| Book: all 6 details required, never invented | `interpret.js` grounding, `flow.js#planBooking` |
| 15-min grid, 60-min lead, horizon 25 Nov, Mon-Fri 09-17, holiday 19 Nov, provider days, lunch | `scheduling.js#validateSlot`, all values from Config |
| Read calendar first; overlaps, manual events and all-day events are busy; back-to-back OK | `scheduling.js#findConflicts` |
| Unavailable: explain why + **E1** up to 3 valid alternatives over the next 2 working days | `scheduling.js#findAlternatives` |
| Unsupported species/service: decline + staff offer | `UNSUPPORTED` |
| Unique reference, ACTIVE row with event ID, reply has ref/pet/service/provider/date/time/TZ | `flow.js#afterCalendar/afterCreate/afterAppend` |
| Cancel: reference + email (case-insensitive), identical generic failure, row kept as CANCELED | `flow.js#planCancel` |
| **E2** reschedule: same reference, own event ignored, failed move keeps the original | `flow.js#planReschedule/afterRevertPatch` |
| **E3** replay protection | `flow.js#afterLoad` (request hash in CallLog) |
| **E4** Config read at runtime; existing appointments keep their duration | Config tab re-read every request; `duration_min` stored per row |
| Log every request (rejected ones too) | `CallLog` row for every request |
| Conflicting form vs message details: ask first | `interpret.js` conflicts -> `NEEDS_INFO` |
| Gmail confirmation (extension) | `mail.js`, Gmail API `messages.send` |

**Statuses:** `BOOKED`, `RESCHEDULED`, `CANCELED`, `NEEDS_INFO`, `UNAVAILABLE`, `UNSUPPORTED`, `HANDOFF`, `REJECTED`, `VERIFICATION_FAILED`, `NO_CHANGE`, `INFO`, `ERROR`, `NEEDS_ATTENTION`.

---

## Quick start (local, no accounts)

Requires Node.js 18+. There is nothing to install.

```bash
npm start                 # http://localhost:3000
npm test                  # unit + scenario + LLM-fallback + n8n-emulation tests
npm run demo              # prints the 34 judge-style scenarios as a table
npm run emulate:n8n       # runs the scenarios through n8n/workflow.json in the n8n emulator
```

The mock backend stores its data in `data/mock-db.json`. It is seeded with a manual **staff meeting** (Mr Saanp, 16 Nov 14:00-15:00) and an **all-day conference** (Miss Loomri, 20 Nov) to show conflict handling.

To use the real models locally, put `GROQ_API_KEY=...` in `.env` (copy `.env.example`). Without a key, the agent runs on the rule-based interpreter and says so in every response (`model_used: rules-fallback`).

### Dashboard portal

| Page | What it shows |
|---|---|
| Overview | KPIs, request outcomes, which interpreter handled each request, bookings per provider, recent activity |
| Front Desk | Chat with the agent, optional structured fields, one-click examples, **Replay last** (E3), agent trace of every tool call |
| Appointments / Call Log | The two Sheet tabs, searchable |
| Calendar | Both providers' day view with lunch, hours, bookings and staff blocks; add or remove a staff block |
| Gmail Outbox | Rendered confirmation emails (mock mode) |
| Config | Edit Config rows live (validated before saving); e.g. change `S1.duration_minutes` for E4 |
| Reliability Lab | Inject failures (Sheets, Calendar, Gmail, either model) to watch recovery |
| Test Suite | Runs the 34 scenarios in a sandbox from the browser |

### Request format

`POST /webhook/mmvh-front-desk` (local server and n8n use the same path) with JSON or form fields:

| Field | Required | Notes |
|---|---|---|
| `request_id` | yes | Idempotency key (auto-generated if missing) |
| `message` | yes | Free text with the intent and at least one detail |
| `owner_name`, `email`, `pet_name`, `species`, `service`, `date`, `time`, `datetime`, `reference` | no | Optional structured fields; conflicts with the message trigger a question |

```bash
curl -X POST http://localhost:3000/webhook/mmvh-front-desk \
  -H "Content-Type: application/json" \
  -d '{"request_id":"DEMO-01","message":"Book a wellness exam for my dog Milo on 16 November 2026 at 10:00.","owner_name":"Alex Khan","email":"judge@example.com"}'
```

Response (abridged):

```json
{
  "request_id": "DEMO-01",
  "status": "BOOKED",
  "message": "Booked! Reference MMVH-7K3Q9P: Wellness Exam for Milo (dog) with Mr Saanp on Monday, 16 November 2026 at 10:00 AM-10:30 AM (America/Phoenix, UTC-07:00). ...",
  "reference": "MMVH-7K3Q9P",
  "appointment": { "service": "Wellness Exam", "provider": "Mr Saanp", "start_local": "2026-11-16 10:00", "end_local": "2026-11-16 10:30", "timezone": "America/Phoenix" },
  "alternatives": [],
  "model_used": "openai/gpt-oss-120b",
  "email": "sent",
  "logged": true,
  "trace": [ { "step": "calendar_list", "ok": true, "detail": "1 events read for Mr Saanp" } ]
}
```

---

## Google Sheet layout

Templates are in `sheets/` (`npm run google:setup` creates them for you).

- **Config**: `section | key | value | notes`, one rule per row (`clinic hours`, `holidays`, `booking slot_grid_minutes`, `provider Miss Loomri.days`, `service S1.duration_minutes`, ...).
- **Appointments**: `reference, owner_name, email, pet_name, species, service_id, provider, start_local, end_local, event_id, status`, then `service_name, duration_min, request_id, created_at, updated_at`.
- **CallLog**: `request_id, timestamp, message, interpreted_intent, result_status, response, reference`, then `model_used, request_hash, notes`.

Clinic timezone is **America/Phoenix (UTC-07:00)**. Business rules use `ARENA_NOW = 2026-11-11 09:00` from Config; execution logs use real timestamps.

---

## Live Google mode (local server)

1. In Google Cloud Console, enable the **Sheets, Calendar, Gmail and Drive** APIs. Create an OAuth client of type **Desktop app**, and put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`.
2. `npm run google:auth`, approve in the browser, then paste the printed `GOOGLE_REFRESH_TOKEN` into `.env`.
3. `npm run google:setup -- --share judge@example.com` creates the Sheet and both calendars (**MMVH - Mr Saanp**, **MMVH - Miss Loomri**). It shares the calendars with edit access and the sheet with view access, then prints the IDs to put in `.env`.
4. Set `GOOGLE_MODE=live`, then `npm start`.

## Running it on n8n

1. `npm run build:n8n` writes `n8n/workflow.json` with placeholder IDs. `npm run build:n8n -- --env` fills in the IDs from `.env` instead.
2. In n8n, go to **Import from file**, then open the **Engine** node and check `SETTINGS` (spreadsheet + calendar IDs, models, Gmail).
3. Assign credentials:
   - **Google Sheets OAuth2** to `Sheets: Read/Write`
   - **Google Calendar OAuth2** to `Calendar: Read/Write/Delete`
   - **Gmail OAuth2** to `Gmail: Send`
   - a **Header Auth** credential (`Authorization` = `Bearer gsk_...`) to both `LLM:` nodes
4. Activate, then `POST https://<your-n8n>/webhook/mmvh-front-desk`.

> The generated workflow is tested here with an n8n emulator (`n8n/emulator.js`). It runs the workflow JSON node by node with n8n semantics: Code nodes with `$input`/`$runIndex`/`$('Engine').first(0, run)`, Switch rules, HTTP expressions and `onError` handling. The emulator stands in for n8n, so do one smoke run after importing into a real n8n instance.

---

## Project structure

```
src/engine/        pure JS, runs in Node and inside the n8n Code node
  flow.js          the workflow state machine (steps, recovery, replay, logging)
  interpret.js     LLM prompt, JSON parsing, grounding, conflict detection
  parse.js         deterministic extraction (dates, times, names, species, services)
  scheduling.js    booking rules, availability, alternatives
  guardrails.js    handoff, injection and privacy detection
  config.js        Config tab parsing + defaults
  google.js        exact Google REST request builders + row codecs
  mail.js          MIME + base64url Gmail messages (pure JS)
  respond.js       customer-facing wording built from tool results
src/adapters/      mockGoogle (in-memory APIs + fault injection), liveGoogle (OAuth), llmClient (Groq chain)
src/runtime/       runner, settings/.env, scenario suite
src/server.js      webhook + dashboard API (zero dependencies)
public/            dashboard portal (vanilla HTML/CSS/JS)
n8n/               build.js (generator), emulator.js, workflow.json (generated)
scripts/           demo, n8n emulation, Google OAuth + setup
sheets/            CSV templates for the three tabs
tests/             node:test suites
```

## Notes

- This is a fictional scheduling exercise: the agent gives no medical assessment, diagnosis or dosing, ever.
- Use synthetic contacts. Never commit `.env`; workflow exports contain no API keys (credentials stay in n8n).
