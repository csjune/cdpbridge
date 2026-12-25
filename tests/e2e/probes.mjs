// These functions run in the isolated test browser, not Node. A separate MV3
// extension observes the actual UI and tab state without reattaching a debugger.
export function recordMute(origin) {
  chrome.tabs.onUpdated.addListener((tabId, delta, tab) => {
    if (!tab.url?.startsWith(origin + "/mute")) return;
    if (delta.status !== "complete" && !delta.mutedInfo) return;
    fetch(origin + "/event", {
      method: "POST",
      body: JSON.stringify({
        name: delta.mutedInfo ? "muted-changed" : "muted-initial",
        tabId, muted: tab.mutedInfo.muted, active: tab.active,
      }),
    });
  });
}

export function recordOverlay(origin) {
  if (location.origin !== origin) return;
  const report = (name, extra) => navigator.sendBeacon("/event", JSON.stringify({ name, ...extra }));
  const observer = new MutationObserver(findOverlay);
  observer.observe(document, { childList: true, subtree: true });
  findOverlay();

  function findOverlay() {
    const host = document.getElementById("cdpbridge-overlay-host");
    if (!host) return;
    observer.disconnect();
    const root = chrome.dom.openOrClosedShadowRoot(host);
    const border = root.querySelector("#cdpbridge-border");
    const pill = root.querySelector("#cdpbridge-pill-wrap");
    const button = root.querySelector("#cdpbridge-stop-btn");
    button.addEventListener("click", (e) => report("stop-click", { trusted: e.isTrusted }), true);

    // Wait for the CSS transition so both hit testing and final opacity are real.
    let last;
    let timer;
    function measure() {
      const state = border.dataset.state;
      const visible = pill.dataset.visible === "true";
      const opacity = Number(getComputedStyle(pill).opacity);
      const borderOpacity = Number(getComputedStyle(border).opacity);
      if (state === "active" && visible && opacity === 1) {
        report("visible");
      } else if (state === "hidden" && !visible && opacity === 0 && borderOpacity === 0) {
        report("hidden");
      } else {
        timer = setTimeout(measure, 30);
      }
    }
    let activeCount = 0;
    function changed() {
      if (border.dataset.state === last) return;
      last = border.dataset.state;
      clearTimeout(timer);
      measure();
      if (location.pathname === "/mute-late" && last === "active") {
        activeCount += 1;
        if (activeCount === 2) {
          // Input.dispatchMouseEvent would itself wait on the pending focus emulation.
          fetch("/hold/stop").then(() => button.click());
        }
      }
    }
    new MutationObserver(changed).observe(border, { attributes: true, attributeFilter: ["data-state"] });
    changed();
  }
}

// Preloaded only in a disposable copy for timing-sensitive cases. Always run the
// real API, but gate delivery of its successful result at the requested boundary.
export function holdReply(origin, mode) {
  const hold = (name) => fetch(`${origin}/hold/${name}`);
  if (mode === "mute") {
    let armed = false;
    const update = chrome.tabs.update.bind(chrome.tabs);
    chrome.tabs.update = async (id, props) => {
      const result = await update(id, props);
      if (props.url?.includes("/mute-late#armed")) armed = true;
      if (armed && props.muted) await hold("mute");
      return result;
    };
  } else if (mode === "remove") {
    const remove = chrome.tabs.remove.bind(chrome.tabs);
    chrome.tabs.remove = async (id) => {
      const result = await remove(id);
      chrome.tabs.remove = remove;
      await hold("remove");
      return result;
    };
  } else if (mode === "overlay") {
    const send = chrome.tabs.sendMessage.bind(chrome.tabs);
    chrome.tabs.sendMessage = async (id, message, ...rest) => {
      const result = await send(id, message, ...rest);
      if (message.type === "CDPBRIDGE_OVERLAY_STATE" && message.active && result?.ok) {
        await hold("overlay");
      }
      return result;
    };
  }

  // Ordering a JSON-RPC notification before releasing a reply isn't sufficient:
  // the cancellation must have crossed the native messaging boundary as well.
  const connect = chrome.runtime.connectNative.bind(chrome.runtime);
  chrome.runtime.connectNative = (name) => {
    const port = connect(name);
    port.onMessage.addListener((msg) => {
      if (msg.type === "cancel") {
        fetch(origin + "/event", { method: "POST", body: JSON.stringify({ name: "cancelled" }) });
      }
    });
    return port;
  };
}
