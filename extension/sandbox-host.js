(() => {
  const params = new URLSearchParams(window.location.search);
  const scopeId = params.get("scopeId") || "default";

  let worker = null;
  let attached = false;
  let terminated = false;

  function notifyParentError(error) {
    try {
      window.parent.postMessage(
        {
          type: "cdpbridge-repl:worker-error",
          scopeId,
          error: error ? String(error) : "Worker error",
        },
        "*"
      );
    } catch {
      // Ignore parent post failure
    }
  }

  function cleanupWorker() {
    if (!worker) return;
    worker.onerror = null;
    worker.onmessageerror = null;
    try {
      worker.terminate();
    } catch {
      // Ignore termination failure
    }
    worker = null;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || msg.scopeId !== scopeId) return;

    if (msg.type === "cdpbridge-repl:attach-port") {
      if (attached || terminated || !event.ports?.[0] || typeof msg.workerCode !== "string") {
        return;
      }
      attached = true;
      try {
        const blob = new Blob([msg.workerCode], { type: "text/javascript" });
        const blobUrl = URL.createObjectURL(blob);
        worker = new Worker(blobUrl);
        URL.revokeObjectURL(blobUrl);
        worker.onerror = (errEvt) => {
          notifyParentError(errEvt?.message || "Worker runtime error");
        };
        worker.onmessageerror = () => {
          notifyParentError("Worker message deserialization error");
        };
        worker.postMessage({ type: "cdpbridge-repl:worker-port" }, [event.ports[0]]);
      } catch (err) {
        cleanupWorker();
        notifyParentError(err?.message || String(err));
      }
      return;
    }

    if (msg.type === "cdpbridge-repl:terminate") {
      terminated = true;
      cleanupWorker();
    }
  });

  window.parent.postMessage({ type: "cdpbridge-repl:ready", scopeId }, "*");
})();
