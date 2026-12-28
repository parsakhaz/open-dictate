// Native Cocoa/Quartz integration, loaded only on macOS. Cocoa identities are application PIDs: restoring
// a target activates that application's last window. Accessibility supplies text-focus confirmation.
import koffi from 'koffi';
import type { DesktopAdapter } from './desktop';
import { expectGenerated } from './generated-input';

/** The keys Dictate posts, by macOS key code, and the code each one comes back through the hook as. */
const POSTED: Record<number, number> = { 0: 0x41, 9: 0x56, 36: 0x0d, 55: 0x5b };

export function createMacDesktop(): DesktopAdapter & { batterySaverOn(): boolean; listeningAllowed(): boolean; postingAllowed(): boolean; requestListening(): boolean } {
  // Load AppKit before looking up its Objective-C classes.
  koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit');
  const objc = koffi.load('/usr/lib/libobjc.A.dylib');
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
  const ax = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices');
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const cls = objc.func('objc_getClass', 'void *', ['str']);
  const selector = objc.func('sel_registerName', 'void *', ['str']);
  const message = objc.func('objc_msgSend', 'void *', ['void *', 'void *']);
  const messagePid = objc.func('objc_msgSend', 'int', ['void *', 'void *']);
  const messageInteger = objc.func('objc_msgSend', 'intptr', ['void *', 'void *']);
  const messageWithPid = objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'int']);
  const activate = objc.func('objc_msgSend', 'bool', ['void *', 'void *', 'uint64']);
  const messageBool = objc.func('objc_msgSend', 'bool', ['void *', 'void *']);
  const release = cf.func('CFRelease', 'void', ['void *']);
  const string = cf.func('CFStringCreateWithCString', 'void *', ['void *', 'str', 'uint32']);
  const stringToBuffer = cf.func('CFStringGetCString', 'bool', ['void *', 'void *', 'long', 'uint32']);
  const createAX = ax.func('AXUIElementCreateApplication', 'void *', ['int']);
  const attribute = ax.func('AXUIElementCopyAttributeValue', 'int', ['void *', 'void *', koffi.out(koffi.pointer('void *'))]);
  const createKey = cg.func('CGEventCreateKeyboardEvent', 'void *', ['void *', 'uint16', 'bool']);
  const setFlags = cg.func('CGEventSetFlags', 'void', ['void *', 'uint64']);
  const setUnicode = cg.func('CGEventKeyboardSetUnicodeString', 'void', ['void *', 'ulong', 'void *']);
  const post = cg.func('CGEventPost', 'void', ['uint32', 'void *']);
  const canListen = cg.func('CGPreflightListenEventAccess', 'bool', []);
  const canPost = cg.func('CGPreflightPostEventAccess', 'bool', []);
  const requestListen = cg.func('CGRequestListenEventAccess', 'bool', []);
  const UTF8 = 0x08000100;
  const NO_VALUE = -25212; // kAXErrorNoValue
  const commandFlag = 1 << 20;

  const foregroundWindow = () => {
    const workspace = message(cls('NSWorkspace'), selector('sharedWorkspace'));
    const app = message(workspace, selector('frontmostApplication'));
    return app ? messagePid(app, selector('processIdentifier')) : 0;
  };
  const live = (pid: number) => {
    if (pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  function event(key: number, down: boolean, flags = 0, text?: string): boolean {
    const e = createKey(null, key, down);
    if (!e) return false;
    try {
      setFlags(e, flags);
      if (text !== undefined) setUnicode(e, text.length, Buffer.from(text, 'utf16le'));
      expectGenerated(POSTED[key], down);
      post(0, e); // kCGHIDEventTap
      return true;
    } finally { release(e); }
  }
  /** The role of the app's focused element: '' if it can't be read, undefined while the app names none. */
  function focusedRole(pid: number): string | undefined {
    const app = createAX(pid);
    if (!app) return '';
    const focusedName = string(null, 'AXFocusedUIElement', UTF8);
    const roleName = string(null, 'AXRole', UTF8);
    const appRole = [null];
    const focused = [null];
    const role = [null];
    try {
      // Chromium apps (Chrome, Slack, VS Code) describe their pages only once someone has read the app's own role, and
      // need a moment to start. Until then they name no focused element, whatever has the focus.
      if (attribute(app, roleName, appRole) !== 0) return '';
      const error = attribute(app, focusedName, focused);
      if (error === NO_VALUE) return undefined;
      if (error !== 0 || !focused[0]) return '';
      if (attribute(focused[0], roleName, role) !== 0 || !role[0]) return '';
      const buf = Buffer.alloc(256);
      return stringToBuffer(role[0], buf, buf.length, UTF8) ? buf.toString('utf8').replace(/\0.*$/s, '') : '';
    } finally {
      if (role[0]) release(role[0]);
      if (focused[0]) release(focused[0]);
      if (appRole[0]) release(appRole[0]);
      release(focusedName); release(roleName); release(app);
    }
  }
  return {
    clipboardVersion: () => Number(messageInteger(message(cls('NSPasteboard'), selector('generalPasteboard')), selector('changeCount'))),
    listeningAllowed: () => canListen(),
    postingAllowed: () => canPost(),
    requestListening: () => requestListen(),
    foregroundWindow,
    isWindow: live,
    setForeground: (pid) => {
      if (!live(pid)) return false;
      const app = messageWithPid(cls('NSRunningApplication'), selector('runningApplicationWithProcessIdentifier:'), pid);
      return !!app && activate(app, selector('activateWithOptions:'), 3);
    },
    windowPid: (pid) => pid,
    windowClass: () => '',
    looksLikeNoTextTarget: (pid) => !live(pid),
    caretRect: () => null,
    hasTextCaret: (pid) => {
      if (foregroundWindow() !== pid) return false;
      const role = focusedRole(pid);
      return role === undefined ? undefined : ['AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField'].includes(role);
    },
    sendCtrlV: () => {
      // Modifier events carry the flag through V up, followed by a clean Command up.
      const accepted = [event(55, true, commandFlag), event(9, true, commandFlag), event(9, false, commandFlag), event(55, false)];
      return accepted.filter(Boolean).length;
    },
    sendEnter: () => event(36, true) && event(36, false),
    typeText: (text) => {
      for (const char of text.replace(/\r\n?/g, '\n')) {
        if (char === '\n') { if (!event(36, true) || !event(36, false)) return false; }
        else if (!event(0, true, 0, char) || !event(0, false, 0, char)) return false;
      }
      return true;
    },
    batterySaverOn: () => messageBool(message(cls('NSProcessInfo'), selector('processInfo')), selector('isLowPowerModeEnabled')),
  };
}
