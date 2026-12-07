const OFFSCREEN_URL = "offscreen.html";

async function clearSession(badge = "") {
    await chrome.action.setBadgeText({ text: badge });
    try {
        await chrome.runtime.sendMessage({ target: "clock", type: "CLOCK_STOP" });
    } catch {
        // no reporter in the tab
    }
    if (await chrome.offscreen.hasDocument()) {
        await chrome.offscreen.closeDocument().catch(() => {});
    }

    if (badge === "ERR") {
        setTimeout(() => chrome.action.setBadgeText({ text: "" }), 3000);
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

async function beginSession(tab, language) {
    // A second start would fight the live capture for the only offscreen document.
    if (await chrome.offscreen.hasDocument()) throw new Error("Capture is already running");
    if (!tab?.id) throw new Error("No active tab id");

    await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: [chrome.offscreen.Reason.USER_MEDIA],
        justification: "Capture tab audio for live transcription"
    });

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

    await chrome.runtime.sendMessage({
        target: "offscreen",
        type: "START",
        streamId,
        title: page.title || tab.title || "Lecture",
        course: page.course || "",
        url: tab.url || "",
        language: language || "en"
    });

    await chrome.action.setBadgeBackgroundColor({ color: "#c62828" });
    await chrome.action.setBadgeText({ text: "REC" });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.target !== "background") return;

    if (message.type === "STOPPED") {
        void clearSession();
    } else if (message.type === "ERROR") {
        console.error("EchoScribe capture error:", message.message);
        void clearSession("ERR");
    } else if (message.type === "STATE") {
        void chrome.offscreen.hasDocument().then((capturing) => sendResponse({ capturing }));
        return true;
    } else if (message.type === "START") {
        // The panel names the tab and the language.
        void chrome.tabs
            .get(message.tabId)
            .then((tab) => beginSession(tab, message.language))
            .then(() => sendResponse({ ok: true }))
            .catch(async (error) => {
                console.error("EchoScribe start failed:", error);
                await clearSession("ERR");
                sendResponse({ ok: false, error: error.message || String(error) });
            });
        return true;
    }
});

// The icon is only a door: capture starts and stops from the panel.
chrome.action.onClicked.addListener((tab) => {
    if (!tab.id || !chrome.sidePanel?.open) return;
    void chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
});
