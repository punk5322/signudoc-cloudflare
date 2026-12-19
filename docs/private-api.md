# Private API

A firm's own system, such as a case management system, can make, send and follow envelopes with a key instead of a signed-in browser. The API is private: each key is made by whoever runs the install, for one firm, and there is no sign-up for it.

## How firms and keys work

- A **firm** is bound to one sender account on the install. That account owns the firm's envelopes and sends them: invitations go out under its name, its dashboard lists them, and the completion email reaches it. Each firm needs an account of its own, so two firms never share envelopes.
- A firm calls with a **key**, `sdk_` and 43 more characters, in `Authorization: Bearer <key>`. Only the key's SHA-256 is stored; the key is shown once, when it is made. A firm may hold several keys at once so one can be replaced without a gap.
- Every call finds an envelope by its id **and** the firm together. Another firm's envelope, or one the firm's account made in the browser, answers `404` whatever its id.

### Setting a firm up

1. In the app, make the firm's sender account and verify its email address.
2. With the install's database URL, make the firm and its first key:

   ```bash
   DATABASE_URL=postgres://... npm run api-clients -- --create --name "Firm name" --email sender@firm.example
   ```

   It prints the firm's id, the key's id and the key. Store the key in the firm's system now.

3. To hear about the firm's envelopes, add its webhook as [Events](#events) says.
4. Later: `--add-key --client <firm id>` makes another key, `--revoke --key <key id>` stops one at once, and `--list` shows every firm and key with when each was last used.

## Calls

All bodies and answers are JSON unless said otherwise. Answers are never cached.

| Call                                     | What it does                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------ |
| `POST /api/v1/envelopes`                 | Makes an envelope and, unless `send` is `false`, sends it.                     |
| `GET /api/v1/envelopes?externalRef=...`  | Finds the firm's envelope by its own reference.                                |
| `GET /api/v1/envelopes/{id}`             | The envelope's status and each signer's.                                       |
| `POST /api/v1/envelopes/{id}/send`       | Sends a draft made with `send: false`. Body below.                             |
| `POST /api/v1/envelopes/{id}/nudge`      | Emails a reminder to the signer whose turn it is.                              |
| `POST /api/v1/envelopes/{id}/void`       | Voids a sent envelope or closes a draft. Body `{ "reason": "..." }`, optional. |
| `GET /api/v1/envelopes/{id}/signed-pdf`  | The sealed PDF, once finished.                                                 |
| `GET /api/v1/envelopes/{id}/certificate` | The audit certificate, once finished.                                          |

### Making an envelope

```json
{
  "externalRef": "matter-1042-retainer",
  "title": "Retainer agreement",
  "pdfBase64": "JVBERi0xLjcK...",
  "signers": [
    { "name": "Riley Example", "email": "riley@example.com", "order": 1 },
    { "name": "Casey Example", "email": "casey@example.com", "order": 2 }
  ],
  "fields": [
    {
      "signer": 1,
      "type": "signature",
      "page": 1,
      "x": 0.1,
      "y": 0.8,
      "width": 0.3,
      "height": 0.05
    },
    {
      "signer": 1,
      "type": "date",
      "page": 1,
      "x": 0.5,
      "y": 0.8,
      "width": 0.2,
      "height": 0.04
    }
  ],
  "send": true,
  "expiresInDays": 30,
  "reminderIntervalDays": 3,
  "permittedUseConfirmed": true
}
```

- `externalRef` is the firm's own reference, up to 200 characters, unique within the firm. It is what makes the call safe to repeat (below).
- `pdfBase64` is one PDF of up to 20 MB, checked as an upload in the browser is.
- `signers` sign in `order` (1 to 10 signers). Left out, the list order is used.
- `fields` place each signer's fields: `signer` is the signer's `order`; `page` counts from 1; `x`, `y`, `width` and `height` are fractions of the page from its top-left corner. `type` is one of `signature`, `initials`, `date`, `name`, `text`, `checkbox`, `number`, `dropdown` or `radio`, with `options` for a dropdown and `groupId` for radio buttons, as in the editor. Every signer needs at least one `signature` field to send.
- `send` defaults to `true`. With `false`, the call makes a draft and emails nobody; `fields` may then be left out and placed in SignuDoc at the envelope's `url`, and the draft sent there or with the send call ([Placing fields in SignuDoc](#placing-fields-in-signudoc)).
- `permittedUseConfirmed: true` confirms the envelope is an ordinary business agreement, as the Send button asks in the browser. It is required to send.
- `aiFields` is refused: AI field placement sends the PDF to an outside model and is offered in the editor only. `webhookUrl` and other unknown keys are ignored: a firm's webhook is set up once by the operator, as [Events](#events) says.

The answer is the envelope's status (below) and `duplicate`: `201` with `duplicate: false` when this call made it, `200` with `duplicate: true` when it was already there.

### Sending a draft

The send call takes `{ "permittedUseConfirmed": true }`, with `expiresInDays` and `reminderIntervalDays` as in the making call. Without `permittedUseConfirmed: true` it is refused with `400`. The answer is the envelope's status. A draft without a `signature` field for every signer is refused with `400`, and an envelope already sent with `409`.

### Closing a draft

A draft that will not be sent is closed with the void call, as a sent envelope is voided. It becomes `voided`, nobody is emailed (nobody was invited), and the firm's webhook hears `envelope.voided`. It cannot be sent afterwards, and a repeated make call for its `externalRef` answers it with `duplicate: true`. While another call is still setting the draft up, the void answers `409` with `inProgress`. Deleting a draft in SignuDoc's own pages sends no event, so a firm's system should close its drafts with this call.

### Repeating a call is safe

A call that times out may be sent again with the same body:

- If the firm already has an envelope under that `externalRef` with the same PDF, the answer is that envelope, and nobody is emailed again.
- If an earlier call made the draft but failed before sending, the repeat sets its signers and fields again and sends it.
- While another call for the same envelope is still being handled, the answer is `409` with `{ "inProgress": true, "id": "..." }`. Ask again in a moment.
- The same `externalRef` with a different PDF is refused with `409`.

`GET /api/v1/envelopes?externalRef=...` finds the envelope when the answer to the first call was lost.

### Status

```json
{
  "id": "5f0c...",
  "externalRef": "matter-1042-retainer",
  "title": "Retainer agreement",
  "status": "completed",
  "createdAt": 1797640000,
  "sentAt": 1797640001,
  "completedAt": 1797650000,
  "declinedAt": null,
  "voidedAt": null,
  "expiresAt": 1800232001,
  "signers": [
    {
      "order": 1,
      "name": "Riley Example",
      "email": "riley@example.com",
      "status": "signed",
      "signedAt": 1797645000,
      "declinedAt": null
    }
  ],
  "completion": {
    "signedPdfSha256": "9a1f...",
    "certificateSha256": "41c7..."
  },
  "url": "https://sign.example.com/envelopes/5f0c..."
}
```

`status` is `draft`, `sent`, `completed`, `declined` or `voided`. An envelope whose deadline passed stays `sent` with `expiresAt` in the past, as in the app. A signer's is `pending`, `notified`, `signed` or `declined`. Times are Unix seconds.

`completion` is set only when the envelope is finished and verified: sealed, every signer signed, and the fingerprints of both files recorded when it was sealed. Until then it is `null`.

### The finished files

`signed-pdf` and `certificate` answer `409` until `completion` is set. After that they answer the PDF with:

- `x-content-sha256`: the file's SHA-256, which matches `completion`. Check it before filing the file.
- `content-disposition`: a file name made from the title.

Each file is read from storage and checked against the fingerprint recorded when the envelope was sealed. A file that no longer matches is never served (`500`), and nothing is rebuilt; a file the retention period removed answers `410`.

### Errors

Errors are `{ "error": "..." }` with: `400` for a request that cannot be used, `401` for a missing, unknown or revoked key, `404` for an envelope the firm does not have, `409` for one in the wrong state (a send of a sent envelope, files before completion) or a repeat in progress, `429` with `retry-after` when a firm makes more than 600 calls in 10 minutes or one address sends more than 20 bad keys in 10 minutes.

## Events

A firm's own system can hear about its envelopes instead of asking for the status. Whoever runs the install adds the firm's webhook:

```bash
DATABASE_URL=postgres://... BETTER_AUTH_SECRET=... npm run api-clients -- --add-webhook --client <firm id> --url https://cms.firm.example/api/webhooks/signudoc --events sent,completed
```

It needs the install's own `BETTER_AUTH_SECRET`, since the signing secret is stored encrypted with a key made from it; with another value the install cannot read the secret back and each delivery fails saying so. It prints the webhook's id and its signing secret, `whsec_...`, shown once: store the secret in the firm's system now. `--events` takes any of `sent`, `viewed`, `signed`, `completed`, `declined`, `voided` and `expired`, every one when left out. `--remove-webhook --webhook <id>` removes it, `--list` shows each firm's webhooks by host, and a firm may have up to 10.

A firm's webhook works as the install's own webhooks do ([Webhooks and Google Drive](webhooks-and-drive.md)): the same URL checks, `X-Signature` header, retries and stable `id`. It differs in two ways:

- It hears only about the firm's own envelopes, whether the API or the firm's staff in the editor made the change, and nothing about any other firm's or the install's other envelopes.
- `data.envelope` also carries `externalRef`, and for `envelope.completed`, `documents.signedPdfUrl` and `documents.certificateUrl` are the API's own `/api/v1/envelopes/{id}/signed-pdf` and `/certificate` calls, which take the firm's key.

An event says what happened, not that the files are ready: before filing anything, read the status and check `completion`, then fetch the files as [The finished files](#the-finished-files) says.

Settings, Integrations neither lists nor removes a firm's webhooks; those are the operator's, through the command above.

## Placing fields in SignuDoc

A firm's staff can place the fields themselves instead of the firm's system sending them:

1. The firm's system makes the envelope with `"send": false` and no `fields`. The answer's `url` opens the draft in SignuDoc.
2. Staff signed in to the firm's account open the `url`, place the fields and send it there. Only that account can open, change or send the draft; any other signed-in account gets "not found".
3. The firm's system hears `envelope.sent` on its webhook, or reads `status` and `sentAt`. A repeated make call for the same `externalRef` answers the sent envelope with `duplicate: true` and sends nothing, and the send call answers `409`.
