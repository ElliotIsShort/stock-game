/** Demo stand-in for `firebase/app`. */
const app = { name: "[demo]", options: {} };
export function initializeApp() {
  return app;
}
export function getApps() {
  return [app];
}
export function getApp() {
  return app;
}
export type FirebaseApp = typeof app;
