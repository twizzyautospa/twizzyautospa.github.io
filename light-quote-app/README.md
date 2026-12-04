# Light Quote App

White-label quoting and booking software for Christmas light installers.

A homeowner answers a short quiz, adds their address and a photo, and sees their own home lit up in three colours with a price range. The installer gets the lead with photos and a satellite measuring tool, sends a firm quote, and the homeowner accepts and picks an install date.

The platform is called Lumiquote. The name can be changed on the admin Overview page.

## The three faces

| Who | URL | What they do |
|---|---|---|
| Homeowner | `/q/<installer-link-name>` then `/r/<private-token>` | Quiz, preview, price, accept and book. Shows only the installer's brand. |
| Installer | `/app` | Leads, roofline measuring, quote builder, branding, pricing, integrations. |
| Platform owner | `/admin` | Every installer and every lead, add or pause installers, open any installer's dashboard. |

Installers and the owner sign in at `/login` with a username and password. An installer's username comes from their business name; capitals, spaces and punctuation are ignored when they type it.

## How it is built

- Static pages in `public/` (plain HTML, CSS and ES modules, no build step).
- One API function, `netlify/functions/api.mts`, serving `/api/*`.
- One background function, `netlify/functions/previews.mts`, that makes the lighting previews.
- Shared code in `netlify/lib/`.
- Netlify Database (Postgres) for installers and leads. Schema in `netlify/database/migrations/`.
- Netlify Blobs for photos and preview images. They are served only through `/api/file/...`, which checks the customer's token or a signed-in owner.
- Leaflet (vendored in `public/vendor/leaflet`) with Esri satellite imagery, and Photon for address lookup. Both are set in one place each (`TILES` in `public/js/lib.js`, `lookup` in `public/js/quiz.js`) so they can be swapped for Google or Mapbox.

## Settings (environment variables)

| Variable | Needed | Purpose |
|---|---|---|
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | Yes | The platform owner's sign-in. Password must be 8+ characters. Without both, admin sign-in is off. |
| `SESSION_SECRET` | No | 32+ characters. If unset, one is generated and stored in the database. |
| `PREVIEW_PROVIDER` | No | `off` disables previews, `mock` returns the original photo (testing). Default: on when Gemini credentials exist. |
| `PREVIEW_MODEL` | No | Image model. Default `gemini-3.1-flash-image`. |
| `GEMINI_API_KEY` | No | Only if not using Netlify AI Gateway, which injects it automatically on credit-based plans after the first production deploy. |
| `RESEND_API_KEY`, `EMAIL_FROM` | No | Turns on email alerts to installers through Resend. |
| `GHL_TOKEN`, `GHL_LOCATION_ID` | No | Turns on the GoHighLevel sync for linked installers. |

On Netlify, variables must include the **Functions** scope, and a redeploy is needed after changing them.

## Run it locally

```bash
npm install
```

```bash
netlify dev
```

```bash
netlify database migrations apply
```

Put `ADMIN_USERNAME`, `ADMIN_PASSWORD` and `PREVIEW_PROVIDER=mock` in a `.env` file first (see `.env.example`). Then open `http://localhost:8888/login`.

```bash
npm test
```

## Pricing and plans

The quiz asks what the customer needs: lights supplied, installed and taken down (a first-time setup); installation and takedown with their own lights; installation only; or something else, described in their own words. Roofline is priced per foot in three parts, each set by the installer in Settings and each its own line on the estimate and the quote: lights (default $3), installation ($6) and takedown ($1.50). The storey multiplier applies to installation and takedown, not the lights. Tree and shrub prices are for all three parts; a customer who needs fewer pays the same share of them as those parts make up of the per-foot rates, to the nearest dollar. First-time setups are told the second year costs less: the quiz option is tagged, the estimate shows next year's installation-and-takedown range, and the quote shows next year's price and the saving, worked out from the quote's own lines (each line records how much of it pays for lights). A "something else" request shows no estimate and is never auto-quoted; the quote builder starts from the full job for the installer to edit.

## Lighting previews

The first photo is sent to an image model with a prompt built only from the customer's choices (which areas, how much of the roofline).

**One image per request.** Only the customer's chosen colour is made up front. Each other colour is made the first time someone taps it, on the customer's page or in the installer's lead view, so pictures nobody looks at are never paid for. The customer can change the lit areas twice (the look they are viewing is remade); the installer can remake the existing previews any time. A failed colour can be retried once.

**Who pays.** By default every preview runs on the platform's allowance (Netlify AI Gateway, or `GEMINI_API_KEY`). The owner can switch on "Let installers run previews on their own Google AI key" on the Overview; until then nothing about keys is shown to installers and a saved key is ignored. With it on, each installer can have their own Google AI key, pasted by them in Settings or by the owner under Installers → Manage. Their previews then go straight to Google on that key and Google bills them. The key is checked with Google before saving, stored encrypted with the server secret, and never sent back to a browser (only its last four characters are shown). Installers without a key use the platform's allowance (Netlify AI Gateway, or `GEMINI_API_KEY`) unless the owner unticks that on the Overview, in which case they get no previews. Google's image models have no free tier, so a key needs billing switched on.

**Cost.** The owner picks the picture quality on the Overview: Standard (`gemini-3.1-flash-image`, about 7¢ an image) or Economy (`gemini-3.1-flash-lite-image`, about 3¢). `PREVIEW_MODEL` overrides both. Images are counted per installer per month (`preview_usage`), with a separate count of those that ran on the platform's allowance. Each installer has a daily request cap in Settings, and each device is limited to six requests an hour.

## Connecting other systems

**Outbound webhook.** Each installer can set a webhook URL in Settings. The app POSTs JSON for `lead.created`, `quote.sent`, `quote.accepted` and `quote.declined`:

```json
{ "event": "quote.accepted", "sentAt": "2026-11-11T18:00:00.000Z",
  "data": { "leadId": "...", "status": "booked", "customer": { "name": "...", "email": "...", "phone": "..." },
            "address": "...", "quote": { "total": 959 }, "booking": { "date": "2026-11-27" },
            "customerUrl": "https://.../r/...", "dashboardUrl": "https://.../app#lead=..." } }
```

**Inbound API.** A CRM or booking portal can push a request, or a confirmed booking, into an installer's dashboard. The key is in the installer's Settings.

```bash
curl -X POST https://YOUR-SITE/api/inbound/leads \
  -H "Authorization: Bearer lq_..." \
  -H "Content-Type: application/json" \
  -d '{"name":"Jane Doe","phone":"555-0100","email":"jane@example.com","address":"12 Elm St, Springfield","service":"roofline","plan":"installTakedown","bookingDate":"2026-12-01","source":"crm","externalId":"JOB-1042","notes":"Front only"}'
```

`name` and one of `phone` or `email` are required. `service` is `roofline`, `trees` or `full`. Sending `bookingDate` (YYYY-MM-DD) files it as booked.

## GoHighLevel sync

An installer can be linked to one pipeline in the platform's GoHighLevel location. The link is set by the platform owner, never by the installer: in the admin console open **Installers → Manage → GoHighLevel pipeline**, pick the pipeline, check the stage suggested for each step and save. It is stored in the `crm` column on the installer.

- **Out, as it happens:** a new request upserts the contact (matched by phone or email) and creates an opportunity in the first stage, or links to the opportunity that contact already has in the pipeline. Saving a quote, the customer accepting or declining, and status changes in the dashboard move the opportunity to the matching stage and set its value. Notes are added to the contact.
- **In, on demand:** nothing runs on a timer, so the site uses no compute while idle. The owner presses "Pull from pipeline now" on the admin Overview, and then opportunities moved to the booked, completed or lost stage update the linked lead. Jobs booked in the pipeline that did not start as a quote request are added to the dashboard, from the moment the link was created onward.
- **Quote follow-ups:** when a quote has gone unanswered for the installer's follow-up period (2 days unless changed in the link; 0 turns it off), the same pull adds the tag `lumiquote-quote-followup` to the contact and a note saying why. A GoHighLevel workflow triggered by that tag sends the reminder. Each quote is chased once; the tag comes off when the customer accepts or declines, when the job is booked or lost in the pipeline, or when a new quote is sent (which restarts the clock). When a quote is sent, three contact fields are filled for the message to use: `{{contact.lumiquote_quote_link}}`, `{{contact.lumiquote_quote_total}}` and `{{contact.lumiquote_company}}`. The fields are created in the CRM account the first time they are needed if the token is allowed to add custom fields; otherwise add three text fields for contacts by hand, named "Lumiquote quote link", "Lumiquote quote total" and "Lumiquote company", and they are picked up by name.
- Sync failures never block a request. The error is saved on the lead and shown in the lead view and on the admin Overview, which also has a "Pull from pipeline now" button.
- Needs `GHL_TOKEN` and `GHL_LOCATION_ID` on the site. `GHL_API_BASE` points the client at a stand-in server for local testing.
- Booking dates made in the LeadThru portal are stored by the portal, not in GoHighLevel, so imported jobs arrive without a date.

## Not built yet

- Online payment. Quotes show the total only; there is no deposit step.
- Automatic text messages. Installers send the quote link with one tap from their own phone or email.
- Custom domains or subdomains per installer. Links are `/q/<name>` on the platform's domain.
- Installer self-signup and billing. The owner creates installer accounts in `/admin`.
