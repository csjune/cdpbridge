(() => {
  if (globalThis.__cdpbridgeOverlayCss) return;

  globalThis.__cdpbridgeOverlayCss = `
    :host {
      all: initial;
    }
    @keyframes cdpbridgeAuroraBreath {
      0%, 100% {
        opacity: 0.72;
        filter: hue-rotate(0deg);
      }
      50% {
        opacity: 1;
        filter: hue-rotate(28deg);
      }
    }
    @keyframes cdpbridgeDotPulse {
      0%, 100% { transform: scale(0.92); opacity: 0.8; }
      50% { transform: scale(1.18); opacity: 1; }
    }
    @keyframes cdpbridgeRingExpand {
      0% {
        opacity: 0.95;
        transform: translate(-50%, -50%) scale(0.2);
      }
      100% {
        opacity: 0;
        transform: translate(-50%, -50%) scale(1.65);
      }
    }

    #cdpbridge-border {
      position: fixed;
      inset: 0;
      pointer-events: none;
      opacity: 0;
      transition: opacity 220ms ease;
      box-sizing: border-box;
    }
    #cdpbridge-border[data-state="active"] {
      opacity: 1;
    }
    #cdpbridge-border[data-state="idle"] {
      opacity: 0.45;
    }
    #cdpbridge-border-rim {
      position: absolute;
      inset: 0;
      pointer-events: none;
      box-shadow: inset 0 0 0 2.5px rgba(56, 242, 214, 0.85);
    }
    #cdpbridge-border-aurora {
      position: absolute;
      inset: 0;
      pointer-events: none;
      box-shadow:
        inset 0 0 22px rgba(56, 242, 214, 0.72),
        inset 0 0 46px rgba(56, 189, 248, 0.44),
        inset 0 0 78px rgba(139, 92, 246, 0.28);
      animation: cdpbridgeAuroraBreath 2.6s ease-in-out infinite;
    }
    #cdpbridge-border[data-state="idle"] #cdpbridge-border-aurora {
      animation: none;
      opacity: 0.35;
    }
    #cdpbridge-border[data-paused="true"] #cdpbridge-border-aurora {
      animation-play-state: paused;
    }

    #cdpbridge-pill-wrap {
      position: fixed;
      left: 50%;
      bottom: 20px;
      transform: translateX(-50%) translateY(10px);
      opacity: 0;
      pointer-events: none;
      transition: opacity 180ms ease, transform 180ms ease;
      z-index: 2;
    }
    #cdpbridge-pill-wrap[data-visible="true"] {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
    #cdpbridge-pill-wrap[data-inert="true"] {
      opacity: 0 !important;
      pointer-events: none !important;
    }
    #cdpbridge-pill {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      padding: 7px 10px 7px 14px;
      border-radius: 999px;
      background: rgba(11, 17, 32, 0.88);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid rgba(56, 242, 214, 0.42);
      box-shadow:
        0 12px 30px rgba(0, 0, 0, 0.36),
        0 0 18px rgba(56, 242, 214, 0.2);
      font: 500 12.5px/1.2 system-ui, -apple-system, sans-serif;
      color: #f1f5f9;
      user-select: none;
    }
    #cdpbridge-pill-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #38f2d6;
      box-shadow: 0 0 10px #38f2d6;
      animation: cdpbridgeDotPulse 1.6s ease-in-out infinite;
    }
    #cdpbridge-border[data-state="idle"] ~ #cdpbridge-pill-wrap #cdpbridge-pill-dot {
      animation: none;
      background: #38bdf8;
    }
    #cdpbridge-stop-btn {
      pointer-events: auto;
      border: 1px solid rgba(248, 113, 113, 0.5);
      background: rgba(239, 68, 68, 0.18);
      color: #fecaca;
      border-radius: 999px;
      padding: 4px 10px;
      font: 600 11.5px/1.2 system-ui, -apple-system, sans-serif;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease;
    }
    #cdpbridge-pill-wrap[data-inert="true"] #cdpbridge-stop-btn {
      pointer-events: none;
    }
    #cdpbridge-stop-btn:hover {
      background: rgba(239, 68, 68, 0.38);
      color: #ffffff;
    }

    #cdpbridge-cursor-layer {
      position: fixed;
      top: 0;
      left: 0;
      pointer-events: none;
      user-select: none;
      z-index: 3;
      opacity: 0;
      transition: opacity 180ms ease-out;
      will-change: transform, opacity;
      transform: translate3d(-100px, -100px, 0);
    }
    #cdpbridge-cursor-layer[data-on="true"] {
      opacity: 1;
      transition-duration: 100ms;
    }
    #cdpbridge-cursor-svg-wrap {
      transform-origin: 2px 2px;
      filter:
        drop-shadow(0 0 6px rgba(56, 242, 214, 0.85))
        drop-shadow(0 2px 6px rgba(0, 0, 0, 0.45));
    }
    #cdpbridge-cursor-tag {
      position: absolute;
      left: 16px;
      top: 18px;
      padding: 2px 6px;
      border-radius: 999px;
      background: rgba(11, 17, 32, 0.92);
      border: 1px solid rgba(56, 242, 214, 0.7);
      color: #38f2d6;
      font: 700 10px/1.2 system-ui, -apple-system, sans-serif;
      letter-spacing: 0.04em;
      white-space: nowrap;
    }

    .cdpbridge-ring {
      position: fixed;
      width: 34px;
      height: 34px;
      border-radius: 50%;
      border: 2px solid #38f2d6;
      box-shadow: 0 0 12px rgba(56, 242, 214, 0.65);
      pointer-events: none;
      animation: cdpbridgeRingExpand 420ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }
    .cdpbridge-ring.secondary {
      width: 22px;
      height: 22px;
      border-color: #ffffff;
      animation-duration: 320ms;
    }

    #cdpbridge-toast {
      position: fixed;
      bottom: 66px;
      left: 50%;
      transform: translateX(-50%);
      padding: 7px 14px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.92);
      border: 1px solid rgba(148, 163, 184, 0.4);
      color: #f8fafc;
      font: 500 12px/1.3 system-ui, -apple-system, sans-serif;
      opacity: 0;
      pointer-events: none;
      transition: opacity 160ms ease;
    }
    #cdpbridge-toast[data-show="true"] {
      opacity: 1;
    }
  `;
})();
