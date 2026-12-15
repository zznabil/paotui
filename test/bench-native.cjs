// Safety adapter shared by historical and candidate benchmarks. It prevents
// legacy audit fallback from capturing the user's display; window calls still
// use the selected native binary unchanged. No plugin installation is changed.
const addon = require(process.env.PAOTUI_BENCH_NATIVE);
class WindowOnlySession extends addon.DesktopSession {
 capture(target, ...args) {
  if (!/^\d+$/.test(String(target))) return Promise.reject(new Error('CaptureFailed: benchmark permits only owned window captures'));
  return super.capture(target, ...args);
 }
 captureRegion(target, ...args) {
  if (!/^\d+$/.test(String(target))) return Promise.reject(new Error('CaptureFailed: benchmark permits only owned window captures'));
  return super.captureRegion(target, ...args);
 }
}
module.exports = { ...addon, DesktopSession: WindowOnlySession };
