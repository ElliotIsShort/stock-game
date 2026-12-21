/** Demo stand-in for `firebase-admin/app`. */
const app = { name: "[demo]" };
export function initializeApp() {
  return app;
}
export function getApps() {
  return [app];
}
export function getApp() {
  return app;
}
