const OFFSCREEN_URL = "offscreen.html";
const errorBadgeTimers = new Map();
let offscreenCreation = null;

async function ensureOffscreen() {
    if (await chrome.offscreen.hasDocument()) return;
    if (!offscreenCreation) {
        offscreenCreation = chrome.offscreen
            .createDocument({
                url: OFFSCREEN_URL,
                reasons: [chrome.offscreen.Reason.USER_MEDIA],
                justification: "Capture tab audio for live transcription"
            })
            .catch(async (error) => {
                if (!(await chrome.offscreen.hasDocument())) throw error;
            })
            .finally(() => {
                offscreenCreation = null;
            });
    }
    await offscreenCreation;
}

async function isTabCapturing(tabId) {
    if (tabId == null) return false;
    try {
        if (!(await chrome.offscreen.hasDocument())) return false;
        const reply = await chrome.runtime.sendMessage({
            target: "offscreen",
            type: "STATE",
            tabId
        });
        return Boolean(reply?.capturing);
    } catch {
        return false;
    }
}

async function offscreenSessionCount() {
    try {
        if (!(await chrome.offscreen.hasDocument())) return 0;
        const reply = await chrome.runtime.sendMessage({ target: "offscreen", type: "STATE" });
        return Number(reply?.count) || 0;
    } catch {
        return 0;
    }
}

function clearErrorBadgeTimer(tabId) {
    const timer = errorBadgeTimers.get(tabId);
    if (timer) {
        clearTimeout(timer);
        errorBadgeTimers.delete(tabId);
    }
}

async function clearSession(tabId, badge = "") {
    if (tabId != null) {
        try {
            await chrome.action.setBadgeText({ text: badge, tabId });
        } catch {
            // tab was closed
        }
        try {
            await chrome.tabs.sendMessage(tabId, { target: "clock", type: "CLOCK_STOP" });
        } catch {
            // no reporter in the tab
        }
    }

    if ((await offscreenSessionCount()) === 0 && (await chrome.offscreen.hasDocument())) {
        await chrome.offscreen.closeDocument().catch(() => {});
    }

    if (badge === "ERR" && tabId != null) {
        clearErrorBadgeTimer(tabId);
        const timer = setTimeout(() => {
            errorBadgeTimers.delete(tabId);
            void chrome.action.setBadgeText({ text: "", tabId }).catch(() => {});
        }, 3000);
        errorBadgeTimers.set(tabId, timer);
    }
}

// Serialized into the page: it must not touch anything outside its own body.
function readPageInfo() {
    const text = (value) => (value || "").replace(/\s+/g, " ").trim();
    const key = (value) => text(value).toLowerCase();

    const brands = location.hostname
        .split(".")
        .filter((part) => part.length >= 4 && !["www", "learn", "app", "courses", "course"].includes(part));

    // "Web Dev Cohort 2026 by ChaiCode" is a course, not a video called "by ChaiCode".
    const stripBrand = (value) => {
        const out = text(value);
        for (const brand of brands) {
            const pattern = new RegExp(`\\s*(?:[|·—–-]|\\bby\\b)\\s*${brand}\\s*$`, "i");
            if (pattern.test(out)) return text(out.replace(pattern, ""));
        }
        return out;
    };

    let course = "";
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
            const parsed = JSON.parse(script.textContent);
            for (const node of Array.isArray(parsed) ? parsed : [parsed]) {
                const type = node?.["@type"];
                const types = Array.isArray(type) ? type : [type];
                if (types.includes("Course") || types.includes("CourseInstance")) course = text(node.name);
            }
        } catch {
            // a broken block is not worth a failure
        }
    }

    const heading = [...document.querySelectorAll("h1")]
        .map((node) => text(node.textContent))
        .find((value) => value.length > 2 && value.length < 200);
    const pageTitle = stripBrand(document.title);
    // Lesson pages keep the course in <title>; when the heading differs, it names the video.
    const video = heading && key(heading) !== key(pageTitle) ? heading : pageTitle;
    const candidates = [
        course,
        stripBrand(document.querySelector('meta[property="og:title"]')?.content),
        pageTitle
    ];

    return {
        title: video,
        // Same name twice is noise, so an equal course comes back empty.
        course: candidates.find((value) => value && key(value) !== key(video)) || ""
    };
}

async function beginSession(tab, language, autoResume) {
    if (!tab?.id) throw new Error("No active tab id");
    if (await isTabCapturing(tab.id)) {
        const error = new Error("Capture is already running in this tab");
        error.keepSession = true;
        throw error;
    }

    await ensureOffscreen();

    const streamId = await chrome.tabCapture.getMediaStreamId({
        targetTabId: tab.id
    });

    // A missing player is not fatal: the server falls back to session time.
    try {
        await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["video-clock.js"]
        });
    } catch (error) {
        console.warn(`executeScript: ${error.message}`);
    }

    try {
        await chrome.tabs.sendMessage(tab.id, {
            target: "clock",
            type: "AUTO_RESUME",
            enabled: autoResume !== false
        });
    } catch (error) {
        console.warn(`tabs.sendMessage: ${error.message}`);
    }

    // Page headings beat the tab title, which often names the course only.
    let page = {};
    try {
        const [info] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: readPageInfo
        });
        page = info?.result || {};
    } catch (error) {
        console.warn(`executeScript: ${error.message}`);
    }

    const reply = await chrome.runtime.sendMessage({
        target: "offscreen",
        type: "START",
        tabId: tab.id,
        streamId,
        title: page.title || tab.title || "Lecture",
        course: page.course || "",
        url: tab.url || "",
        language: language || "en"
    });
    if (!reply?.ok) {
        const error = new Error(reply?.error || "Could not start capture");
        error.keepSession = Boolean(reply?.error?.includes("already running"));
        throw error;
    }

    clearErrorBadgeTimer(tab.id);
    await chrome.action.setBadgeBackgroundColor({ color: "#c62828", tabId: tab.id });
    await chrome.action.setBadgeText({ text: "REC", tabId: tab.id });
}

async function handleVideoChanged(tab) {
    if (!tab?.id || !(await isTabCapturing(tab.id))) return;

    let page = {};
    try {
        const [info] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: readPageInfo
        });
        page = info?.result || {};
    } catch (error) {
        console.warn(`executeScript: ${error.message}`);
    }

    let current = tab;
    try {
        current = await chrome.tabs.get(tab.id);
    } catch {
        // tab closed before the new lesson metadata was read
    }

    await chrome.runtime
        .sendMessage({
            target: "offscreen",
            type: "ROTATE",
            tabId: tab.id,
            title: page.title || current.title || "Lecture",
            course: page.course || "",
            url: current.url || tab.url || ""
        })
        .catch(() => {});
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.target !== "background") return;

    if (message.type === "STOPPED") {
        void clearSession(message.tabId);
    } else if (message.type === "ERROR") {
        console.error("EchoScribe capture error:", message.message);
        void clearSession(message.tabId, "ERR");
    } else if (message.type === "STATE") {
        void isTabCapturing(message.tabId).then((capturing) => sendResponse({ capturing }));
        return true;
    } else if (message.type === "VIDEO_CHANGED") {
        void handleVideoChanged(sender.tab);
    } else if (message.type === "START") {
        // The panel names the tab and the language.
        void chrome.tabs
            .get(message.tabId)
            .then((tab) => beginSession(tab, message.language, message.autoResume))
            .then(() => sendResponse({ ok: true }))
            .catch(async (error) => {
                console.error("EchoScribe start failed:", error);
                if (!error.keepSession) await clearSession(message.tabId, "ERR");
                sendResponse({ ok: false, error: error.message || String(error) });
            });
        return true;
    }
});

const PANEL_PATH = "sidepanel.html";

async function configureTabPanel(tabId, enabled) {
    if (tabId == null || !chrome.sidePanel?.setOptions) return;
    try {
        const options = enabled
            ? { tabId, path: PANEL_PATH, enabled: true }
            : { tabId, enabled: false };
        await chrome.sidePanel.setOptions(options);
    } catch (error) {
        console.warn(`sidePanel.setOptions: ${error.message || error}`);
    }
}

async function disableExistingTabPanels() {
    try {
        const tabs = await chrome.tabs.query({});
        await Promise.all(tabs.map((tab) => configureTabPanel(tab.id, false)));
    } catch (error) {
        console.warn(`tabs.query: ${error.message || error}`);
    }
}

// Panels are opt-in per tab; new tabs must not inherit an open panel.
if (chrome.sidePanel?.setOptions) {
    void chrome.sidePanel.setOptions({ enabled: false }).catch((error) => {
        console.warn(`sidePanel.setOptions: ${error.message || error}`);
    });
}
chrome.runtime.onInstalled?.addListener(() => {
    void disableExistingTabPanels();
});
chrome.runtime.onStartup?.addListener(() => {
    void disableExistingTabPanels();
});
chrome.tabs.onCreated.addListener((tab) => {
    void configureTabPanel(tab.id, false);
});

// The icon is only a door: capture starts and stops from the panel.
chrome.action.onClicked.addListener((tab) => {
    if (!tab.id || !chrome.sidePanel?.open) return;
    // Both calls must stay synchronous: Chrome drops the user gesture after an await.
    if (chrome.sidePanel.setOptions) {
        void configureTabPanel(tab.id, true);
    }
    chrome.sidePanel.open({ tabId: tab.id }).catch((error) => {
        console.warn(`sidePanel.open: ${error.message || error}`);
    });
});
