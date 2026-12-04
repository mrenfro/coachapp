# Proof — Coach Studio

Turn fitness clients' check-ins into branded Instagram and TikTok posts.

This one project contains three things:

| Part | What it is | Folder |
|---|---|---|
| **Server** | Node.js + SQLite. Handles coach accounts, client data, check-in links and photo storage. | `server/` |
| **Web app** | The coach studio and the client check-in page. The server hosts it. | `web/` |
| **Mobile apps** | iOS and Android apps built with Capacitor from the same web app. | `ios/`, `android/` (you generate these) |

Clients **don't need an account**. Each client gets a private link (`https://your-domain/#join-…`) where they log their weight, workouts, photos and sharing permission.

---

## 1. Try it on your computer

You need [Node.js 24 or newer](https://nodejs.org).

```bash
npm install
npm start
```

Open http://localhost:3000 and create an account. Three sample clients load so you can try everything.
Data is saved in `./data/` (the database plus uploaded photos).

---

## 2. Host it on your own server

You need:
- Any Linux VPS with 1 GB of RAM (DigitalOcean, Hetzner, Linode, Lightsail and similar all work)
- A domain name
- Docker installed on the server

1. **Point your domain at the server.** Add a DNS `A` record such as `app.yourdomain.com` that points to the server's IP.
2. **Copy this folder to the server.** Use `git clone`, `scp` or `rsync`.
3. **Set your domain.** Edit `Caddyfile` and replace `app.yourdomain.com` with your domain.
4. **Fill in settings:** `cp .env.example .env`, then edit `.env`. At minimum, set `PUBLIC_URL`.
   Sections 3 and 4 below cover email and payments.
5. **Start it:**
   ```bash
   docker compose up -d --build
   ```
   Caddy fetches a free HTTPS certificate on its own. Your app is now live at `https://app.yourdomain.com`.

**Updating:** run `git pull && docker compose up -d --build`.

**Backups:** everything lives in the `proof-data` Docker volume. Back it up daily, for example:
```bash
docker run --rm -v proof-app_proof-data:/data -v $PWD:/backup alpine tar czf /backup/proof-$(date +%F).tgz /data
```

**Without Docker:** run `npm ci --omit=dev && DATA_DIR=/var/lib/proof node server/server.js` under systemd or pm2, with Nginx or Caddy in front for HTTPS.

---

## 3. Password reset emails

Coaches tap **Forgot password?** and get an emailed link. The link works once and expires after 1 hour, and using it signs the coach out on all their devices.
The server sends this email through an email API. Pick one provider:

- **[Resend](https://resend.com):** verify your domain, create an API key, then set `EMAIL_PROVIDER=resend`.
- **[Postmark](https://postmarkapp.com):** verify your domain, copy the *Server API token*, then set `EMAIL_PROVIDER=postmark`.

Then set `EMAIL_API_KEY`, and set `EMAIL_FROM` to an address on your verified domain, e.g. `Proof <no-reply@yourdomain.com>`.
While you test, `EMAIL_PROVIDER=console` prints the reset link in the server log (`docker compose logs proof`) instead of sending it.

---

## 4. Payments (Stripe subscriptions)

New coaches get a free trial (`TRIAL_DAYS`, 14 by default). After it ends they can still **view** everything, but saving changes and uploading photos are paused until they subscribe.
Client check-in links keep working either way, so clients are never caught out.

If `STRIPE_SECRET_KEY` is empty, billing is off and everything is free, which is handy for running it just for yourself.

**Setup (start in Stripe *test mode*):**
1. Create a [Stripe](https://dashboard.stripe.com) account.
2. **Product catalogue → Add product**, for example "Proof Pro". Add a **recurring** monthly price and, optionally, a yearly one. Copy each price ID (`price_…`) into `STRIPE_PRICE_MONTHLY` and `STRIPE_PRICE_YEARLY`.
3. **Developers → API keys:** copy the secret key (`sk_test_…`) into `STRIPE_SECRET_KEY`.
4. **Developers → Webhooks → Add endpoint:**
   - URL: `https://app.yourdomain.com/api/stripe/webhook`
   - Events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
   - Copy the signing secret (`whsec_…`) into `STRIPE_WEBHOOK_SECRET`.
5. **Settings → Billing → Customer portal:** turn it on and allow customers to cancel, switch plans and update their card. This powers the **Manage billing** button.
6. Restart the server with `docker compose up -d`. Then test with Stripe's card `4242 4242 4242 4242` and any future date and CVC.
7. When everything works, switch Stripe to live mode, create live prices, a live webhook and a live key, and update `.env`.

**Testing webhooks on your computer:** install the [Stripe CLI](https://docs.stripe.com/stripe-cli) and run
`stripe listen --forward-to localhost:3000/api/stripe/webhook`. Use the `whsec_…` it prints.

**What the coach sees, under Account → Your plan:** trial days left, plan cards with prices pulled live from Stripe, Stripe's hosted checkout, a **Manage billing** button (change plan, update card, invoices, cancel), and warnings for failed payments or a plan that's about to end. Deleting an account also cancels its subscription.

### Payments inside the iOS and Android apps

By default the **phone apps show plan status only**: no prices, no "Choose a plan" button and no billing links. Coaches subscribe on the website and simply sign in on the app. This is the safest setup for app review everywhere.

The rules on linking from an app to web payments now differ by country and change often:
- On the **US** App Store, apps may link to web checkout.
- Outside the US, Apple generally still forbids it unless you hold a special entitlement.
- Google Play has its own regional programs and fees for external links.

If you confirm that linking is allowed for every country you ship to, set `nativePurchaseLinks: true` in `web/config.js`. If it isn't allowed somewhere, ship separate builds or use in-app purchases. Read the current [App Review Guidelines 3.1](https://developer.apple.com/app-store/review/guidelines/#payments) and [Google Play Payments policy](https://support.google.com/googleplay/android-developer/answer/9858738) before turning it on.

---

## 5. Build the iOS and Android apps

The apps are the same web app running inside a native shell, and they talk to your server.
They also use the phone's native share sheet, so coaches can send a post straight to Instagram or TikTok, or save it to Photos.

### One-time setup

1. **Point the apps at your server.** Edit `web/config.js`:
   ```js
   window.PROOF_CONFIG = { apiBase: "https://app.yourdomain.com", publicUrl: "https://app.yourdomain.com" };
   ```
   This change is harmless for the hosted web version too. Redeploy after editing it.
2. **Set your app ID.** In `capacitor.config.json`, change `appId` to a reverse domain you own, such as `com.yourbusiness.proof`.
   You can't change it after you publish.
3. **Create the native projects, icons and splash screens:**
   ```bash
   npm install
   npm run app:add      # creates ios/ and android/
   npm run app:assets   # makes every icon and splash size from assets/
   npm run app:sync     # copies web/ into both apps
   ```
   To use your own logo, replace the PNGs in `assets/` before running `app:assets`.

Run `npm run app:sync` again every time you change anything in `web/`.

### Android (any computer)

1. Install [Android Studio](https://developer.android.com/studio) and run `npm run android`.
2. Test it on an emulator or a phone with the ▶ button.
3. For release, go to **Build → Generate Signed App Bundle** and create a keystore. **Keep the keystore and its password safe.** You need them for every future update.
4. The output is an `.aab` file, which is what you upload to Google Play.

### iOS (needs a Mac)

1. Install Xcode from the Mac App Store and run `npm run ios`.
2. In Xcode, select the **App** target. Under **Signing & Capabilities**, pick your Apple Developer team.
3. In Info.plist, add a **Photo Library usage** description (`NSPhotoLibraryUsageDescription`) and a **Camera usage** description (`NSCameraUsageDescription`), for example *"Used to add client progress photos."* Without these, the app crashes the moment someone picks a photo.
4. Go to **Product → Archive**, then **Distribute App → App Store Connect**.

---

## 6. Submit to the app stores

### Accounts and costs
- **Apple Developer Program:** US$99 per year, at https://developer.apple.com/programs/
- **Google Play Console:** US$25 once, at https://play.google.com/console
- New *personal* Google Play accounts must run a closed test with at least 12 testers for 14 days before going public. Registering as an organization avoids this, but requires a D-U-N-S number.

### What both stores ask for
- [ ] **Privacy policy URL.** Fill in every blank in `web/privacy.html`. It's then served at `https://app.yourdomain.com/privacy.html`.
- [ ] **Account deletion.** Already built in, under Brand → Account → Delete account. Google also wants a web page or email address where people can ask for deletion. Use your support email.
- [ ] **Data safety (Google) and App Privacy (Apple) forms.** Declare email, name, photos and health and fitness data (weight), used for app functionality only, with no tracking and no ads. Data is deleted on request.
- [ ] **Screenshots.** For Apple: 6.9" iPhone at 1320×2868, plus 13" iPad screenshots if you support iPad. For Google: phone screenshots, plus a 1024×500 feature graphic.
- [ ] **App icon:** a 1024×1024 PNG with no transparency (`assets/icon-only.png` works).
- [ ] **Support URL or email**, a short description and a full description.
- [ ] **Content rating questionnaire** (Google) and **age rating** (Apple).
- [ ] **A demo account for reviewers.** Create a coach account on your live server and put the email and password in the review notes. **Reviews fail without a working login.**

### Avoiding rejection
- **Apple Guideline 4.2 (minimum functionality).** Apple rejects apps that are "just a website." Proof has real app features: the native share sheet, photo uploads, offline caching of your data, and a full coach workflow. In the review notes, point out that the share sheet sends posts straight to Instagram and TikTok.
- **Apple Guideline 5.1.1 (account deletion).** Already handled.
- **Payments.** The apps don't sell anything by default: coaches pay on your website (section 4). Tell reviewers that subscriptions are bought on the web and the app only lets existing coaches sign in.
- **Server uptime.** Your server must be up during review.

---

## How it works

**API, all under `/api`:**

| Route | Auth | Purpose |
|---|---|---|
| `POST /auth/signup`, `POST /auth/login`, `POST /auth/logout` | – / token | Coach accounts (bcrypt-hashed passwords, 60-day bearer tokens) |
| `POST /auth/forgot`, `POST /auth/reset` | – | Password reset (one-time, 1-hour tokens, stored hashed) |
| `GET /me`, `POST /me/password`, `DELETE /me` | token | Account and billing status, password change, account deletion (cancels the subscription) |
| `POST /billing/checkout`, `POST /billing/portal` | token | Open Stripe Checkout or the Customer Portal |
| `POST /stripe/webhook` | Stripe signature | Keeps subscription status in sync |
| `GET /coach`, `PUT /coach` | token | The coach's whole workspace (brand, clients, coach-entered check-ins, content plan) |
| `GET /coach/submissions` | token | Check-ins clients sent through their links |
| `POST /uploads` | token | Upload a photo (JPEG, PNG or WebP, up to 8 MB) |
| `GET /join/:code`, `POST /join/:code/checkins`, `POST /join/:code/photo`, `POST /join/:code/consent` | link code | The client check-in page |

**Security notes:**
- Client links are 16-character random codes. Removing a client disables their link.
- Photos are served from long random URLs. Anyone who has a photo's exact URL can view it, which is the same model most photo-sharing apps use.
- Auth routes are rate-limited per IP.
- If a coach edits on two devices at the same moment, the last save wins.

**Things to add as you grow:**
- Welcome and receipt emails (Stripe can send receipts for you under Settings → Emails)
- Push notifications for check-in reminders (`@capacitor/push-notifications`)
- Error monitoring
