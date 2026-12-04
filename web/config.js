// Where the app finds your server.
// - Web (served by your own server): leave both empty.
// - iOS / Android builds: set both to your server's https address, e.g. "https://app.yourdomain.com",
//   then run `npm run app:sync` before building.
window.PROOF_CONFIG = {
  apiBase: "",    // address of the API server ("" = same site as this page)
  publicUrl: "",  // address used in client check-in links ("" = same as apiBase or this site)
  // Show plan prices, "Choose a plan" and "Manage billing" inside the iOS/Android apps?
  // Leave false unless you've confirmed the current App Store / Google Play rules allow
  // linking to web payments for every country you ship to (see README, section 4).
  nativePurchaseLinks: false
};
