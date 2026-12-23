// Injected into the captured tab: reports the player position so the server can
// map audio offsets onto video time, and resumes pauses not caused by a click or Space.
// Runs in the extension's isolated world.
(() => {
    const KEY = "__echoScribeClock";
    if (window[KEY]) return;

    const INTERVAL_MS = 500;
    const USER_PAUSE_GRACE_MS = 1000;
    const RESUME_DELAY_MS = 300;
    const previous = { position: -1, paused: null, rate: null };
    const trackedPlayers = new Set();
    const resumeTimers = new Set();
    let timer = null;
    let lastUserInput = -Infinity;
    let autoResume = true;
    let activePlayer = null;
    let waitingForNextVideo = false;
    let endedPlayer = null;
    let endedSource = "";

    function markUserInput() {
        lastUserInput = performance.now();
    }

    function onKeydown(event) {
        if (event.code === "Space" || event.key === " ") markUserInput();
    }

    const inputListeners = [
        ["pointerdown", markUserInput],
        ["mousedown", markUserInput],
        ["click", markUserInput],
        ["touchstart", markUserInput],
        ["keydown", onKeydown],
        ["keyup", onKeydown]
    ];

    function isUserPause(player) {
        if (performance.now() - lastUserInput < USER_PAUSE_GRACE_MS) return true;
        // Native controls swallow DOM input events, so activation is the only signal left.
        return Boolean(player.controls && globalThis.navigator?.userActivation?.isActive);
    }

    function onPause(event) {
        const player = event.currentTarget;
        if (!autoResume || player.ended || isUserPause(player)) return;

        const resumeTimer = setTimeout(() => {
            resumeTimers.delete(resumeTimer);
            if (!autoResume || !player.isConnected || player.ended || !player.paused) return;
            if (isUserPause(player)) return;
            void player.play().catch((error) => {
                console.warn(`videoClock resume failed: ${error.message || error}`);
            });
        }, RESUME_DELAY_MS);
        resumeTimers.add(resumeTimer);
    }

    function playerSource(player) {
        return player.currentSrc || player.src || "";
    }

    function onEnded(event) {
        const player = event.currentTarget;
        if (!player.ended || (player !== activePlayer && player !== pickPlayer())) return;
        activePlayer = null;
        waitingForNextVideo = true;
        endedPlayer = player;
        endedSource = playerSource(player);
        try {
            void chrome.runtime
                .sendMessage({ target: "offscreen", type: "VIDEO_ENDED" })
                .catch(() => {});
        } catch {
            stop();
        }
    }

    function nextVideoPlayer() {
        if (!waitingForNextVideo) return null;
        for (const player of document.querySelectorAll("video, audio")) {
            if (player.readyState < 1 || player.ended) continue;
            if (player === endedPlayer && playerSource(player) === endedSource && player.currentTime > 2) {
                continue;
            }
            return player;
        }
        return null;
    }

    function onNextVideo(player) {
        waitingForNextVideo = false;
        endedPlayer = null;
        endedSource = "";
        activePlayer = player;
        previous.position = -1;
        previous.paused = null;
        previous.rate = null;

        try {
            void chrome.runtime
                .sendMessage({ target: "background", type: "VIDEO_CHANGED" })
                .catch(() => {});
        } catch {
            stop();
            return;
        }

        if (!autoResume || !player.paused || player.ended) return;
        const resumeTimer = setTimeout(() => {
            resumeTimers.delete(resumeTimer);
            if (!autoResume || !player.isConnected || player.ended || !player.paused) return;
            void player.play().catch((error) => {
                console.warn(`videoClock next play failed: ${error.message || error}`);
            });
        }, RESUME_DELAY_MS);
        resumeTimers.add(resumeTimer);
    }

    function instrument(player) {
        if (trackedPlayers.has(player)) return;
        trackedPlayers.add(player);
        player.addEventListener("pause", onPause);
        player.addEventListener("ended", onEnded);
    }

    function pickPlayer() {
        const players = [...document.querySelectorAll("video, audio")];
        return (
            players.find((el) => !el.paused && !el.ended && el.readyState > 0) ||
            players.find((el) => el.tagName === "VIDEO" && !el.ended) ||
            players.find((el) => el.tagName === "VIDEO") ||
            players.find((el) => !el.ended) ||
            players[0] ||
            null
        );
    }

    function reading() {
        const player = pickPlayer();
        if (player) activePlayer = player;
        if (!player || player.readyState === 0) return null;

        let position = player.currentTime;
        if (!Number.isFinite(position) || position < 0) return null;
        if (Number.isFinite(player.duration)) {
            position = Math.min(position, player.duration);
        }

        const rate =
            player.playbackRate >= 0.25 && player.playbackRate <= 4 ? player.playbackRate : 1;
        const paused = Boolean(player.paused || player.ended);

        // Unchanged readings carry nothing new; the server extrapolates between them.
        if (
            position === previous.position &&
            paused === previous.paused &&
            rate === previous.rate
        ) {
            return null;
        }

        previous.position = position;
        previous.paused = paused;
        previous.rate = rate;
        return { position, paused, rate };
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
        for (const resumeTimer of resumeTimers) clearTimeout(resumeTimer);
        resumeTimers.clear();
        for (const player of trackedPlayers) {
            player.removeEventListener("pause", onPause);
            player.removeEventListener("ended", onEnded);
        }
        trackedPlayers.clear();
        activePlayer = null;
        waitingForNextVideo = false;
        endedPlayer = null;
        endedSource = "";
        for (const [type, handler] of inputListeners) window.removeEventListener(type, handler, true);
        chrome.runtime.onMessage.removeListener(onMessage);
        delete window[KEY];
    }

    function tick() {
        for (const player of document.querySelectorAll("video, audio")) instrument(player);
        const nextPlayer = nextVideoPlayer();
        if (nextPlayer) onNextVideo(nextPlayer);
        const sample = reading();
        if (!sample) return;
        try {
            void chrome.runtime
                .sendMessage({ target: "offscreen", type: "VIDEO_CLOCK", ...sample })
                .catch(() => {});
        } catch {
            // Extension reloaded under us; nothing can receive readings any more.
            stop();
        }
    }

    function onMessage(message, _sender, sendResponse) {
        if (message?.target !== "clock") return;
        if (message.type === "CLOCK_STOP") {
            stop();
        } else if (message.type === "AUTO_RESUME") {
            autoResume = message.enabled !== false;
            if (!autoResume) {
                for (const resumeTimer of resumeTimers) clearTimeout(resumeTimer);
                resumeTimers.clear();
            }
            sendResponse?.({ autoResume });
        }
    }

    chrome.runtime.onMessage.addListener(onMessage);
    for (const [type, handler] of inputListeners) window.addEventListener(type, handler, true);

    window[KEY] = true;
    timer = setInterval(tick, INTERVAL_MS);
    tick();
})();
