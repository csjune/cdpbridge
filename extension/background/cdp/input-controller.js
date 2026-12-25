/**
 * CDP mouse, scroll, text, and keyboard input dispatchers with overlay synchronization.
 */

import { awaitWithSignalAndTimeout, raceWithTimeout, sleep, throwIfAborted } from "../shared/async-utils.js";
import { originOf } from "../shared/url-utils.js";
import { isMacPlatform, modifierMask, resolveKeyDescriptor } from "./key-map.js";

const MOUSE_MOVE_ACK_CAP_MS = 60;
const CLICK_HOLD_MS = 15;
const KEY_HOLD_MS = 12;

export class InputController {
  constructor({
    cdp,
    overlayClient = null,
    settings = null,
    timers = globalThis,
    navigatorObj = undefined,
  }) {
    this.cdp = cdp;
    this.overlayClient = overlayClient;
    this.settings = settings;
    this.timers = timers;
    this.navigatorObj = navigatorObj;
  }

  #navigator() {
    return this.navigatorObj !== undefined ? this.navigatorObj : globalThis.navigator;
  }

  async #captureOrigin(tabId) {
    const tab = await Promise.resolve(this.cdp.chromeApi?.tabs?.get?.(tabId)).catch(() => null);
    return originOf(tab?.url);
  }

  async clickAt(
    tabId,
    x,
    y,
    { button = "left", doubleClick = false, modifiers = [], signal = null } = {}
  ) {
    throwIfAborted(signal);
    const nav = this.#navigator();
    const mod = modifierMask(modifiers, nav);
    const btnMask = button === "left" ? 1 : button === "right" ? 2 : 4;
    const count = doubleClick ? 2 : 1;

    await this.cdp.attach(tabId, { signal, wake: true });
    throwIfAborted(signal);
    const expectedOrigin = await this.#captureOrigin(tabId);
    throwIfAborted(signal);
    await this.cdp.ensureFocusEmulation(tabId, { signal, skipFrozenProbe: true });
    throwIfAborted(signal);
    this.cdp.touchTabActivity(tabId);

    if (this.overlayClient) {
      // visual-overlay.js moveCursorTo() already runs dodgePillIfNeeded({ x, y }) in the same message.
      await this.overlayClient.moveCursor(tabId, { x, y, click: true, keepAlive: true });
      throwIfAborted(signal);
    }

    // Bound mouseMoved ack wait so stalled background renderers cannot delay clicks.
    const movePromise = this.cdp
      .sendAttachedCommand(
        tabId,
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          x,
          y,
          button: "none",
          buttons: 0,
          modifiers: mod,
        },
        { expectedOrigin, signal }
      )
      .catch(() => {});
    await awaitWithSignalAndTimeout(
      raceWithTimeout(movePromise, MOUSE_MOVE_ACK_CAP_MS, this.timers),
      { signal }
    );

    for (let c = 1; c <= count; c += 1) {
      await this.cdp.sendAttachedCommand(
        tabId,
        "Input.dispatchMouseEvent",
        {
          type: "mousePressed",
          x,
          y,
          button,
          buttons: btnMask,
          clickCount: c,
          modifiers: mod,
        },
        { expectedOrigin, signal }
      );
      await awaitWithSignalAndTimeout(sleep(CLICK_HOLD_MS, this.timers), { signal });
      await this.cdp.sendAttachedCommand(
        tabId,
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          x,
          y,
          button,
          buttons: 0,
          clickCount: c,
          modifiers: mod,
        },
        { expectedOrigin, signal }
      );
    }
  }

  async hoverAt(tabId, x, y, { signal = null } = {}) {
    throwIfAborted(signal);
    await this.cdp.attach(tabId, { signal, wake: true });
    throwIfAborted(signal);
    const expectedOrigin = await this.#captureOrigin(tabId);
    throwIfAborted(signal);
    await this.cdp.ensureFocusEmulation(tabId, { signal, skipFrozenProbe: true });
    throwIfAborted(signal);
    this.cdp.touchTabActivity(tabId);

    if (this.overlayClient) {
      await this.overlayClient.moveCursor(tabId, { x, y, click: false, keepAlive: true });
      throwIfAborted(signal);
    }

    await this.cdp.sendAttachedCommand(
      tabId,
      "Input.dispatchMouseEvent",
      {
        type: "mouseMoved",
        x,
        y,
        button: "none",
        buttons: 0,
      },
      { expectedOrigin, signal }
    );
  }

  async scrollWheel(tabId, x, y, deltaX = 0, deltaY = 500, { signal = null } = {}) {
    await this.cdp.sendCommand(
      tabId,
      "Input.dispatchMouseEvent",
      {
        type: "mouseWheel",
        x,
        y,
        deltaX,
        deltaY,
      },
      { signal }
    );
  }

  async insertText(tabId, text, { signal = null } = {}) {
    await this.cdp.sendCommand(tabId, "Input.insertText", { text: String(text) }, { signal });
  }

  async dispatchKey(tabId, keyName, modifiers = [], { signal = null, commands = null } = {}) {
    throwIfAborted(signal);
    const { mod, key, code, keyCode, text } = resolveKeyDescriptor(
      keyName,
      modifiers,
      this.#navigator()
    );

    await this.cdp.attach(tabId, { signal, wake: true });
    throwIfAborted(signal);
    const expectedOrigin = await this.#captureOrigin(tabId);
    throwIfAborted(signal);
    await this.cdp.ensureFocusEmulation(tabId, { signal, skipFrozenProbe: true });
    throwIfAborted(signal);
    this.cdp.touchTabActivity(tabId);

    const hasCommands = Array.isArray(commands) && commands.length > 0;
    await this.cdp.sendAttachedCommand(
      tabId,
      "Input.dispatchKeyEvent",
      {
        type: text ? "keyDown" : "rawKeyDown",
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
        modifiers: mod,
        ...(text ? { text, unmodifiedText: text } : {}),
        ...(hasCommands ? { commands } : {}),
      },
      { expectedOrigin, signal }
    );
    await awaitWithSignalAndTimeout(sleep(KEY_HOLD_MS, this.timers), { signal });
    await this.cdp.sendAttachedCommand(
      tabId,
      "Input.dispatchKeyEvent",
      {
        type: "keyUp",
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
        modifiers: mod,
      },
      { expectedOrigin, signal }
    );
  }

  async clearFocusedInput(tabId, { signal = null } = {}) {
    const isMac = isMacPlatform(this.#navigator());
    const selectAllMods = isMac ? ["Meta"] : ["Control"];
    await this.dispatchKey(tabId, "a", selectAllMods, {
      signal,
      ...(isMac ? { commands: ["selectAll"] } : {}),
    });
    await this.dispatchKey(tabId, "Backspace", [], { signal });
  }
}
