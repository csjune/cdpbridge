const GROUP_COLOR_HEX = {
  grey: "#94a3b8",
  blue: "#60a5fa",
  red: "#f87171",
  yellow: "#facc15",
  green: "#4ade80",
  pink: "#f472b6",
  purple: "#c084fc",
  cyan: "#22d3ee",
  orange: "#fb923c",
};

const UI_LANG = (() => {
  try {
    const lang = chrome?.i18n?.getUILanguage?.() || navigator.language || "en";
    return String(lang).toLowerCase().startsWith("ko") ? "ko" : "en";
  } catch {
    return "en";
  }
})();
const IS_KO = UI_LANG === "ko";

const STATIC_STRINGS = {
  en: {
    checking: "Checking...",
    reconnect: "Reconnect",
    profileAlias: "Profile alias",
    profilePlaceholder: "Profile alias (e.g. work, personal)",
    save: "Save",
    guardToggle: "Block foreign iframes (controlled tabs)",
    groupToggle: "Auto-create task tab groups",
    collapseGroupToggle: "Collapse new tab groups by default",
    overlayToggle: "Aurora glow & cursor overlay",
    ungroup: "Ungroup",
    resetWorker: "Reset Worker",
    stopAll: "Stop All",
    domainTitle: "Sensitive Domain Blocklist",
    enableBlocklist: "Enable blocklist",
    addRuleLabel: "Domain or pattern to block",
    addRulePlaceholder: "e.g. mybank.com, *.corp.local, site.com/admin/*",
    add: "Add",
    bulkHint: "One per line or comma-separated (# comment, =exact, * wildcard, /path)",
    saveList: "Save List",
    cancel: "Cancel",
    bulkEdit: "Bulk Edit",
    closeEditor: "Close Editor",
    clearAll: "Clear All",
    managedGroups: "Managed Tab Groups",
    activeTabs: "Debugger / Guard Active Tabs",
    none: "None",
  },
  ko: {
    checking: "연결 확인 중",
    reconnect: "재연결",
    profileAlias: "프로필 별칭",
    profilePlaceholder: "프로필 별칭 (예: 회사, 개인)",
    save: "저장",
    guardToggle: "타 확장 iframe 차단 (제어 탭 전용)",
    groupToggle: "새 탭 작업별 그룹 자동 생성",
    collapseGroupToggle: "새 탭 그룹 기본 접기",
    overlayToggle: "오로라 글로우 & 커서 오버레이",
    ungroup: "그룹 해제",
    resetWorker: "워커 초기화",
    stopAll: "모두 중지",
    domainTitle: "민감 도메인 차단",
    enableBlocklist: "차단 목록 활성화",
    addRuleLabel: "차단할 도메인 또는 패턴",
    addRulePlaceholder: "예: mybank.com, *.corp.local, site.com/admin/*",
    add: "추가",
    bulkHint: "줄바꿈 또는 쉼표로 구분 (# 주석, =정확일치, * 와일드카드, /경로 지원)",
    saveList: "목록 저장",
    cancel: "취소",
    bulkEdit: "일괄 편집",
    closeEditor: "목록 닫기",
    clearAll: "전체 삭제",
    managedGroups: "관리 중인 탭 그룹",
    activeTabs: "디버거 / 가드 활성 탭",
    none: "없음",
  },
};

function t(key) {
  return STATIC_STRINGS[UI_LANG][key] ?? STATIC_STRINGS.en[key] ?? key;
}

function applyStaticLocale() {
  document.documentElement.lang = UI_LANG;
  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll("[data-i18n-placeholder]")) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
  for (const el of document.querySelectorAll("[data-i18n-aria-label]")) {
    el.setAttribute("aria-label", t(el.dataset.i18nAriaLabel));
  }
}

let statusToastTimer = null;
let lastStatus = null;

function isImeEnter(event) {
  return event.isComposing || event.keyCode === 229;
}

function showError(err) {
  const errBox = document.getElementById("errBox");
  if (!errBox) return;
  errBox.textContent = err?.message || String(err);
  errBox.hidden = false;
}

function clearError() {
  const errBox = document.getElementById("errBox");
  if (errBox) errBox.hidden = true;
}

function showStatusToast(message) {
  const toast = document.getElementById("statusToast");
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
  if (statusToastTimer) clearTimeout(statusToastTimer);
  statusToastTimer = setTimeout(() => {
    statusToastTimer = null;
    toast.hidden = true;
  }, 2400);
}

async function runButtonAction(btn, fn, successMessage) {
  if (btn) btn.disabled = true;
  try {
    clearError();
    const res = await fn();
    if (successMessage) {
      showStatusToast(typeof successMessage === "function" ? successMessage(res) : successMessage);
    }
    return res;
  } catch (err) {
    showError(err);
    return null;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function updateDomainPolicy(payload) {
  const resp = await chrome.runtime.sendMessage({
    type: "POPUP_UPDATE_DOMAIN_POLICY",
    ...payload,
  });
  if (!resp || resp.ok === false) {
    throw new Error(resp?.error || (IS_KO ? "차단 목록을 저장하지 못했어" : "Failed to save blocklist"));
  }
  await refreshStatus();
  return resp;
}

function renderDomainPolicy(res) {
  const enabled = res.blockedDomainsEnabled !== false;
  const rules = Array.isArray(res.blockedDomains) ? res.blockedDomains : [];
  const effectiveCount = Number(res.effectiveBlockedCount ?? (enabled ? rules.length : 0));

  const summaryBadge = document.getElementById("domainSummaryBadge");
  if (summaryBadge) {
    if (enabled) {
      summaryBadge.textContent = IS_KO
        ? `ON · ${effectiveCount} 규칙`
        : `ON · ${effectiveCount} ${effectiveCount === 1 ? "rule" : "rules"}`;
      summaryBadge.className = "badge shield";
    } else {
      summaryBadge.textContent = "OFF";
      summaryBadge.className = "badge muted";
    }
  }

  const toggleEl = document.getElementById("blockedDomainsToggle");
  if (toggleEl) toggleEl.checked = enabled;

  const domainBody = document.getElementById("domainBody");
  if (domainBody) domainBody.dataset.disabled = String(!enabled);

  // Active tab quick block / unblock bar
  const activeSiteBar = document.getElementById("activeSiteBar");
  const activeSiteText = document.getElementById("activeSiteText");
  const toggleActiveSiteBtn = document.getElementById("toggleActiveSiteBtn");
  const active = res.activeTab;
  if (activeSiteBar && activeSiteText && toggleActiveSiteBtn) {
    if (active?.hostname) {
      activeSiteBar.hidden = false;
      const host = active.hostname;
      if (active.blocked) {
        activeSiteText.textContent = IS_KO
          ? `차단됨: ${host} (${active.blockedRule})`
          : `Blocked: ${host} (${active.blockedRule})`;
        toggleActiveSiteBtn.textContent = IS_KO ? "차단 해제" : "Unblock";
        toggleActiveSiteBtn.className = "btn-sm";
        toggleActiveSiteBtn.disabled = false;
        toggleActiveSiteBtn.dataset.mode = "remove";
        toggleActiveSiteBtn.dataset.rule = active.blockedRule || host;
      } else {
        activeSiteText.textContent = IS_KO ? `현재 사이트: ${host}` : `Current site: ${host}`;
        toggleActiveSiteBtn.textContent = IS_KO ? "+ 차단" : "+ Block";
        toggleActiveSiteBtn.className = "btn-sm btn-danger";
        toggleActiveSiteBtn.disabled = false;
        toggleActiveSiteBtn.dataset.mode = "add";
        toggleActiveSiteBtn.dataset.rule = host;
      }
    } else {
      activeSiteBar.hidden = true;
    }
  }

  // Blocked rule chips
  const customRuleList = document.getElementById("customRuleList");
  if (customRuleList) {
    customRuleList.textContent = "";
    if (rules.length === 0) {
      const empty = document.createElement("div");
      empty.className = "hint";
      empty.textContent = IS_KO
        ? "추가된 차단 도메인이 없어."
        : "No blocked domains added.";
      customRuleList.appendChild(empty);
    } else {
      for (const rule of rules) {
        const chip = document.createElement("span");
        chip.className = "rule-chip";

        const label = document.createElement("span");
        label.textContent = rule;
        label.title = rule;

        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "chip-remove";
        rmBtn.setAttribute("aria-label", IS_KO ? `${rule} 삭제` : `Remove ${rule}`);
        rmBtn.textContent = "×";
        rmBtn.addEventListener("click", () => {
          void runButtonAction(
            rmBtn,
            () => updateDomainPolicy({ removeRule: rule }),
            IS_KO ? `'${rule}' 차단을 해제했어` : `Removed '${rule}'`
          );
        });

        chip.append(label, rmBtn);
        customRuleList.appendChild(chip);
      }
    }
  }

  const clearBtn = document.getElementById("clearDomainsBtn");
  if (clearBtn) clearBtn.disabled = rules.length === 0;

  const bulkBox = document.getElementById("bulkEditBox");
  const bulkInput = document.getElementById("bulkDomainsInput");
  if (bulkBox && bulkInput && bulkBox.hidden) {
    bulkInput.value = rules.join("\n");
  }
}

async function refreshStatus() {
  const badge = document.getElementById("connBadge");
  const errBox = document.getElementById("errBox");
  const versionWarn = document.getElementById("versionWarn");
  try {
    const res = await chrome.runtime.sendMessage({ type: "POPUP_GET_STATUS" });
    if (!res || res.ok === false) {
      throw new Error(res?.error || (IS_KO ? "상태 정보를 불러오지 못했어" : "Failed to load status"));
    }
    lastStatus = res;

    const extIdEl = document.getElementById("extId");
    const hostMetaEl = document.getElementById("hostMeta");
    const profileInput = document.getElementById("profileNameInput");
    const guardToggle = document.getElementById("guardToggle");
    const groupToggle = document.getElementById("groupToggle");
    const collapseGroupToggle = document.getElementById("collapseGroupToggle");
    const overlayToggle = document.getElementById("overlayToggle");
    const groupInfo = document.getElementById("groupInfo");
    const groupListEl = document.getElementById("groupList");
    const countEl = document.getElementById("attachedCount");
    const listEl = document.getElementById("attachedList");

    extIdEl.textContent = `ID: ${res.extensionId} (v${res.version})`;
    if (hostMetaEl) {
      const info = res.hostInfo;
      if (info && (info.instanceId || info.browserName)) {
        const parts = [info.browserName || info.browser, info.instanceId].filter(Boolean);
        const verSuffix = info.hostVersion ? ` · host v${info.hostVersion}` : "";
        hostMetaEl.textContent = IS_KO
          ? `인스턴스: ${parts.join(" · ")}${verSuffix}`
          : `Instance: ${parts.join(" · ")}${verSuffix}`;
        hostMetaEl.hidden = false;
      } else if (res.profileId) {
        hostMetaEl.textContent = IS_KO
          ? `프로필 ID: ${res.profileId}`
          : `Profile ID: ${res.profileId}`;
        hostMetaEl.hidden = false;
      } else {
        hostMetaEl.hidden = true;
      }
    }
    if (profileInput && document.activeElement !== profileInput) {
      profileInput.value = res.profileName || "";
    }
    if (versionWarn) {
      if (res.codeVersion && res.codeVersion !== res.version) {
        versionWarn.textContent = IS_KO
          ? `⚠ 버전 불일치 (manifest v${res.version} ≠ SW v${res.codeVersion}) — 확장을 새로고침해 줘`
          : `⚠ Version mismatch (manifest v${res.version} ≠ SW v${res.codeVersion}) — reload the extension`;
        versionWarn.hidden = false;
      } else {
        versionWarn.textContent = "";
        versionWarn.hidden = true;
      }
    }

    guardToggle.checked = res.foreignFrameGuardEnabled !== false;
    groupToggle.checked = res.autoTabGroupEnabled !== false;
    if (collapseGroupToggle) {
      collapseGroupToggle.checked = Boolean(res.collapseTabGroupByDefault);
      collapseGroupToggle.disabled = !groupToggle.checked;
    }
    overlayToggle.checked = res.visualOverlayEnabled !== false;

    renderDomainPolicy(res);

    const groups = res.tabGroups || [];
    const totalGroupTabs = groups.reduce((acc, g) => acc + (g.tabCount || 0), 0);
    if (groups.length > 0) {
      groupInfo.textContent = IS_KO
        ? `${groups.length}개 그룹 (${totalGroupTabs}탭)`
        : `${groups.length} ${groups.length === 1 ? "group" : "groups"} (${totalGroupTabs} ${totalGroupTabs === 1 ? "tab" : "tabs"})`;
    } else {
      groupInfo.textContent = t("none");
    }
    if (groups.length === 0) {
      groupListEl.textContent = t("none");
    } else {
      groupListEl.textContent = "";
      for (const g of groups) {
        const row = document.createElement("div");
        row.className = "group-item";
        const left = document.createElement("span");
        left.className = "group-name";
        const dot = document.createElement("span");
        dot.className = "group-dot";
        dot.style.background = GROUP_COLOR_HEX[g.color] || "#22d3ee";
        const title = document.createElement("span");
        title.textContent = g.busy ? `⌛ ${g.title}` : g.title;
        left.append(dot, title);
        const right = document.createElement("span");
        if (IS_KO) {
          right.textContent = `${g.tabCount}탭${g.collapsed ? " · 접힘" : ""}`;
        } else {
          right.textContent = `${g.tabCount} ${g.tabCount === 1 ? "tab" : "tabs"}${g.collapsed ? " · collapsed" : ""}`;
        }
        row.append(left, right);
        groupListEl.appendChild(row);
      }
    }

    if (res.nativeConnected) {
      badge.textContent = IS_KO ? "연결됨" : "Connected";
      badge.className = "badge ok";
      errBox.hidden = true;
    } else {
      badge.textContent = IS_KO ? "연결 안 됨" : "Disconnected";
      badge.className = "badge err";
      if (res.lastNativeError) {
        errBox.textContent = res.lastNativeError;
        errBox.hidden = false;
      } else {
        errBox.hidden = true;
      }
    }

    const attachedIds = res.cdp?.attachedTabIds || [];
    const attachedSet = new Set(attachedIds);
    const controlledIds = res.cdp?.controlledTabIds || [];
    const guardOnlyIds = controlledIds.filter((id) => !attachedSet.has(id));

    if (guardOnlyIds.length > 0) {
      countEl.textContent = IS_KO
        ? `디버거 ${attachedIds.length} · 가드 ${guardOnlyIds.length}`
        : `Debugger ${attachedIds.length} · Guard ${guardOnlyIds.length}`;
    } else {
      countEl.textContent = String(attachedIds.length);
    }

    if (attachedIds.length === 0 && guardOnlyIds.length === 0) {
      listEl.textContent = t("none");
    } else {
      listEl.textContent = "";
      for (const tabId of attachedIds) {
        const info = res.tabMap?.[tabId] || {};
        const row = document.createElement("div");
        row.className = "tab-item";

        const label = document.createElement("span");
        label.className = "tab-title";
        label.textContent = `[${tabId}] ${info.title || info.url || "Tab"}`;

        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = IS_KO ? "분리" : "Detach";
        btn.addEventListener("click", () => {
          void runButtonAction(
            btn,
            async () => {
              const resp = await chrome.runtime.sendMessage({ type: "POPUP_DETACH_TAB", tabId });
              if (resp?.ok === false) throw new Error(resp.error);
              await refreshStatus();
              return resp;
            },
            IS_KO ? `탭 ${tabId} 디버거를 분리했어` : `Detached debugger from tab ${tabId}`
          );
        });

        row.append(label, btn);
        listEl.appendChild(row);
      }

      for (const tabId of guardOnlyIds) {
        const info = res.tabMap?.[tabId] || {};
        const row = document.createElement("div");
        row.className = "tab-item";

        const label = document.createElement("span");
        label.className = "tab-title";
        label.textContent = `[${tabId}] ${info.title || info.url || "Tab"}`;

        const tag = document.createElement("span");
        tag.className = "tab-tag";
        tag.textContent = IS_KO ? "가드 활성" : "Guard";

        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = IS_KO ? "중지" : "Stop";
        btn.addEventListener("click", () => {
          void runButtonAction(
            btn,
            async () => {
              const resp = await chrome.runtime.sendMessage({ type: "POPUP_DETACH_TAB", tabId });
              if (resp?.ok === false) throw new Error(resp.error);
              await refreshStatus();
              return resp;
            },
            IS_KO ? `탭 ${tabId} 가드를 중지했어` : `Stopped guard on tab ${tabId}`
          );
        });

        row.append(label, tag, btn);
        listEl.appendChild(row);
      }
    }
  } catch (err) {
    badge.textContent = IS_KO ? "오류" : "Error";
    badge.className = "badge err";
    showError(err);
  }
}

function bindToggle(elementId, storageKey) {
  const el = document.getElementById(elementId);
  if (!el) return;
  el.addEventListener("change", async (e) => {
    const nextValue = e.target.checked;
    try {
      await chrome.storage.local.set({ [storageKey]: nextValue });
    } catch (err) {
      e.target.checked = !nextValue;
      showError(err);
    }
  });
}

applyStaticLocale();

bindToggle("guardToggle", "foreignFrameGuardEnabled");
bindToggle("groupToggle", "autoTabGroupEnabled");
bindToggle("collapseGroupToggle", "collapseTabGroupByDefault");
bindToggle("overlayToggle", "visualOverlayEnabled");

const blockedDomainsToggle = document.getElementById("blockedDomainsToggle");
if (blockedDomainsToggle) {
  blockedDomainsToggle.addEventListener("change", async (e) => {
    const nextValue = e.target.checked;
    try {
      await updateDomainPolicy({ enabled: nextValue });
      showStatusToast(
        IS_KO
          ? (nextValue ? "민감 도메인 차단을 켰어" : "민감 도메인 차단을 껐어")
          : (nextValue ? "Sensitive domain blocklist enabled" : "Sensitive domain blocklist disabled")
      );
    } catch (err) {
      e.target.checked = !nextValue;
      showError(err);
    }
  });
}

const toggleActiveSiteBtn = document.getElementById("toggleActiveSiteBtn");
if (toggleActiveSiteBtn) {
  toggleActiveSiteBtn.addEventListener("click", () => {
    const mode = toggleActiveSiteBtn.dataset.mode;
    const rule = toggleActiveSiteBtn.dataset.rule;
    if (!rule) return;
    if (mode === "add") {
      void runButtonAction(
        toggleActiveSiteBtn,
        () => updateDomainPolicy({ addRule: rule }),
        IS_KO ? `'${rule}' 도메인을 차단했어` : `Blocked '${rule}'`
      );
    } else if (mode === "remove") {
      void runButtonAction(
        toggleActiveSiteBtn,
        () => updateDomainPolicy({ removeRule: rule }),
        IS_KO ? `'${rule}' 차단을 해제했어` : `Unblocked '${rule}'`
      );
    }
  });
}

const addDomainForm = document.getElementById("addDomainForm");
const domainRuleInput = document.getElementById("domainRuleInput");
const addDomainBtn = document.getElementById("addDomainBtn");
if (domainRuleInput && addDomainForm) {
  domainRuleInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (isImeEnter(e)) return;
      addDomainForm.requestSubmit();
    }
  });
  addDomainForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const raw = (domainRuleInput.value || "").trim();
    if (!raw) return;
    void runButtonAction(
      addDomainBtn,
      async () => {
        const res = await updateDomainPolicy({ addRule: raw });
        domainRuleInput.value = "";
        return res;
      },
      IS_KO ? `차단 규칙 '${raw}'을(를) 추가했어` : `Added block rule '${raw}'`
    );
  });
}

const toggleBulkBtn = document.getElementById("toggleBulkBtn");
const bulkEditBox = document.getElementById("bulkEditBox");
const bulkDomainsInput = document.getElementById("bulkDomainsInput");
const saveBulkBtn = document.getElementById("saveBulkBtn");
const cancelBulkBtn = document.getElementById("cancelBulkBtn");

if (toggleBulkBtn && bulkEditBox && bulkDomainsInput) {
  toggleBulkBtn.addEventListener("click", () => {
    const opening = bulkEditBox.hidden;
    bulkEditBox.hidden = !opening;
    toggleBulkBtn.textContent = opening ? t("closeEditor") : t("bulkEdit");
    if (opening) {
      bulkDomainsInput.value = (lastStatus?.blockedDomains || []).join("\n");
      bulkDomainsInput.focus();
    }
  });
}
if (cancelBulkBtn && bulkEditBox && toggleBulkBtn) {
  cancelBulkBtn.addEventListener("click", () => {
    bulkEditBox.hidden = true;
    toggleBulkBtn.textContent = t("bulkEdit");
  });
}
if (saveBulkBtn && bulkDomainsInput && bulkEditBox && toggleBulkBtn) {
  saveBulkBtn.addEventListener("click", () => {
    void runButtonAction(
      saveBulkBtn,
      async () => {
        const res = await updateDomainPolicy({ domains: bulkDomainsInput.value });
        bulkEditBox.hidden = true;
        toggleBulkBtn.textContent = t("bulkEdit");
        return res;
      },
      (res) =>
        IS_KO
          ? `차단 목록을 저장했어 (${res?.blockedDomains?.length ?? 0}개)`
          : `Saved blocklist (${res?.blockedDomains?.length ?? 0})`
    );
  });
}

const clearDomainsBtn = document.getElementById("clearDomainsBtn");
if (clearDomainsBtn) {
  clearDomainsBtn.addEventListener("click", () => {
    void runButtonAction(
      clearDomainsBtn,
      () => updateDomainPolicy({ clearAll: true }),
      IS_KO ? "차단 목록을 모두 비웠어" : "Cleared all blocked domains"
    );
  });
}

const groupToggleEl = document.getElementById("groupToggle");
const collapseGroupToggleEl = document.getElementById("collapseGroupToggle");
if (groupToggleEl && collapseGroupToggleEl) {
  groupToggleEl.addEventListener("change", () => {
    collapseGroupToggleEl.disabled = !groupToggleEl.checked;
  });
}

const profileForm = document.getElementById("profileForm");
const profileNameInput = document.getElementById("profileNameInput");
const saveProfileBtn = document.getElementById("saveProfileBtn");
async function saveProfileName() {
  const clean = (profileNameInput?.value || "").replace(/\s+/g, " ").trim().slice(0, 32);
  if (profileNameInput) profileNameInput.value = clean;
  await chrome.storage.local.set({ profileName: clean });
  await new Promise((r) => setTimeout(r, 80));
  await refreshStatus();
  return clean;
}
if (profileNameInput && profileForm) {
  profileNameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (isImeEnter(e)) return;
      profileForm.requestSubmit();
    }
  });
  profileForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void runButtonAction(
      saveProfileBtn,
      saveProfileName,
      (name) => {
        if (IS_KO) {
          return name ? `프로필 별칭을 '${name}'(으)로 저장했어` : "프로필 별칭을 비웠어";
        }
        return name ? `Saved profile alias '${name}'` : "Cleared profile alias";
      }
    );
  });
}

const reconnectBtn = document.getElementById("reconnectBtn");
reconnectBtn.addEventListener("click", () => {
  void runButtonAction(
    reconnectBtn,
    async () => {
      const resp = await chrome.runtime.sendMessage({ type: "POPUP_RECONNECT" });
      if (!resp?.ok) {
        throw new Error(resp?.error || (IS_KO ? "Native Host 재연결에 실패했어" : "Failed to reconnect Native Host"));
      }
      setTimeout(() => void refreshStatus(), 250);
      return resp;
    },
    IS_KO ? "Native Host 재연결을 시작했어" : "Reconnecting Native Host..."
  );
});

const ungroupBtn = document.getElementById("ungroupBtn");
ungroupBtn.addEventListener("click", () => {
  void runButtonAction(
    ungroupBtn,
    async () => {
      const resp = await chrome.runtime.sendMessage({ type: "POPUP_UNGROUP_ALL" });
      if (resp?.ok === false) throw new Error(resp.error);
      await refreshStatus();
      return resp;
    },
    (resp) =>
      IS_KO
        ? `탭 그룹을 해제했어 (${resp?.ungroupedTabs ?? 0}탭)`
        : `Ungrouped tabs (${resp?.ungroupedTabs ?? 0})`
  );
});

const resetKernelBtn = document.getElementById("resetKernelBtn");
resetKernelBtn.addEventListener("click", () => {
  void runButtonAction(
    resetKernelBtn,
    async () => {
      const resp = await chrome.runtime.sendMessage({ type: "POPUP_RESET_KERNEL" });
      if (resp?.ok === false) throw new Error(resp.error);
      await refreshStatus();
      return resp;
    },
    IS_KO ? "워커를 초기화했어" : "Reset sandbox worker"
  );
});

const stopAllBtn = document.getElementById("stopAllBtn");
stopAllBtn.addEventListener("click", () => {
  void runButtonAction(
    stopAllBtn,
    async () => {
      const resp = await chrome.runtime.sendMessage({ type: "POPUP_STOP_ALL" });
      if (resp?.ok === false) throw new Error(resp.error);
      await refreshStatus();
      return resp;
    },
    IS_KO ? "모든 탭 제어를 중지했어" : "Stopped all tab control"
  );
});

void refreshStatus();
