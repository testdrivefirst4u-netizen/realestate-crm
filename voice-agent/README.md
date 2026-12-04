# AI Caller voice engine (your own)

The CRM holds the bot's **brain** (training, knowledge, queue, results — screen `/callbot`). This folder is the
**voice engine**: a small always-on service **you run yourself** that makes the actual phone calls. Nothing here
depends on JustConnect or any chargeable bot add-on.

```
CRM (/callbot screen)                 this service                      the phone network
┌──────────────────────┐   claim   ┌──────────────────┐   SIP/audio   ┌──────────────┐
│ queue + brain prompt ├──────────►│ dial · listen ·  ├──────────────►│ Exotel line  │──► the lead
│ results on the lead  │◄──────────┤ think · speak    │               └──────────────┘
└──────────────────────┘  result   └──────────────────┘
                                     speech: Gemini Live (your existing GEMINI_API_KEY)
```

## What it needs

| Piece | Where from | Cost |
|---|---|---|
| This service | `node index.mjs` on any small always-on box (a ₹400–800/month VPS, Fly.io, or even an office PC) | server only |
| `CRM_URL` + `AICALL_ENGINE_SECRET` | the secret is any long random string — set the SAME value in the CRM's env (Vercel) and here | free |
| `COMPANY_ID` | the company this engine calls for (e.g. `CMP-0001`) | — |
| `GEMINI_API_KEY` | the key the CRM already uses — Gemini Live does listen+think+speak in one | ~₹1–3/min of talk |
| An Exotel account + SIP/voice app | exotel.com — an Indian line, TRAI-compliant for calling your own enquiries | number rent + ~₹0.4–1/min |

## Run

```bash
cd voice-agent
npm init -y && npm i ws
CRM_URL=https://your-crm.vercel.app AICALL_ENGINE_SECRET=... COMPANY_ID=CMP-0001 GEMINI_API_KEY=... node index.mjs
```

Without Exotel configured, the engine runs in **dry-run**: it claims queued calls, prints the brain prompt it
would speak from, and reports them back as not answered — so the whole CRM loop (queue → claim → result on the
lead's timeline) can be watched end to end before any telephony exists.

## Finishing the telephony (the one TODO)

`index.mjs` marks a single integration point: `connectCall(phone, prompt)`. Wire it to Exotel's voice stream
(their Stream/Voicebot applet gives a WebSocket of call audio) and bridge that audio to Gemini Live's realtime
session (`wss://generativelanguage.googleapis.com/ws/...`, model `gemini-2.5-flash-native-audio` family), with
the brain prompt as the system instruction. Both sides speak 8kHz/16kHz PCM; the bridge is ~200 lines. When a
call ends, return `{ answered, durationSec, transcript, summary, outcome }` and the engine reports it to the CRM.

Keep to leads who enquired with you (existing business relationship) — that is the TRAI-compliant use.
