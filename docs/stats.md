# Anonymous usage stats

Jarvis can send anonymous usage stats: which features get used, on a random
install id. Your files, what you type, your keys and your conversations stay
on your device. Turn it off in Settings, or on the first screen of the setup
guide.

**Nothing is sent by this build unless a stats endpoint is configured**:
`JARVIS_STATS_URL` in the environment, or `statsUrl` in
`~/Jarvis/Data/settings.json`. Without one, the switch still works and says
"nothing is sent from this build", and no request is ever made. Wire the
endpoint to any HTTPS collector that accepts a JSON `POST` and answers `204`.

## What is sent

One small JSON event at a time, over HTTPS, to that endpoint. There is no
account, token or email on it.

```json
{
  "install_id": "8f3c...-uuid-v4",
  "product": "jarvis",
  "name": "app_open",
  "app_version": "0.2.14",
  "platform": "win32",
  "props": {"os_version": "10.0.22631", "locale": "en-GB"}
}
```

| name | when |
|---|---|
| `install` | the first launch ever on this install id |
| `app_open` | once per start, and once per local calendar day while Jarvis stays in the tray |
| `source_answer` | the one-click "Where did you hear about Jarvis?" answer (Instagram, a friend, Reddit, X, YouTube, search, GitHub, other, or skipped) |
| `first_ask` | the first question or voice command Jarvis answered |
| `ask` | later asks, with the mode: `voice`, `text` or `live` |
| `key_connected` | you saved an AI key or signed in, with the provider and how (`key`, `signin` or `voice`; never the key) |
| `live_session` | a Live call ended, with its length in minutes and whether it was `assistant` or `translate` |
| `stats_off` | you turned stats off; the last event this install ever sends |

`props` only ever carries these keys: `acq_action_id`, `utm_source`,
`utm_medium`, `utm_campaign`, `source`, `mode`, `provider`, `minutes`,
`method`, `unit`, `reason`, `os_version`, `locale`. Values are short labels,
numbers or booleans. Anything else is dropped before sending. Nothing you
type, no file names, no conversation text, no key, no prompt.

## Where the install id lives

`install_id.txt` in the Jarvis data folder:

- Windows: `%USERPROFILE%\Jarvis\Data\install_id.txt`
- Mac: `~/Jarvis/Data/install_id.txt`
- Linux: `~/Jarvis/Data/install_id.txt`

It is a random UUID v4 made on first launch. It is never tied to your email,
account or machine id. Delete the file and the link to everything sent so far
is gone; the next launch makes a fresh id and counts as a new install.

## How to turn it off

Settings → General → "Send anonymous usage stats", switch it off. Jarvis
sends one final `stats_off` event and then nothing, ever, until you switch it
back on. The same switch is on the welcome screen of the setup guide.

Other ways it stays silent:

- `JARVIS_STATS=0` in the environment disables it completely (tests, smoke
  runs, CI). No `stats_off` is sent either; nothing is.
- Unpackaged dev runs send nothing unless `JARVIS_STATS=1`, so hacking on the
  app never pollutes the stats.
- No endpoint (`JARVIS_STATS_URL` or `statsUrl`) means nothing is ever sent.

## How sending behaves

Every send is fire-and-forget: a 4 second timeout, at most one retry on a
network failure or 5xx, and every failure is swallowed. Nothing waits on it,
nothing is logged to you, and the app behaves identically offline.

Once-only bookkeeping flags (`statsInstallSent`, `statsFirstAskSent`,
`statsSourceAsked`) are written only after the server answered with a
non-5xx status, so an offline first run or a server outage does not lose it;
it is retried next time. The bookkeeping lives in `~/Jarvis/Data/settings.json`
alongside the switch.

## Server side

Any collector the endpoint points at should validate the shape, the event
name (closed list above), the props keys and 1 KB props size, rate-limit per
install id per day, and store rows with no public read access. The contract
above is what `showcase/tauri/sidecar/stats.mjs` sends; the tests in
`showcase/tauri/sidecar/test/stats.test.mjs` pin it.
