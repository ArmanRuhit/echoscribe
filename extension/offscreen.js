const WS_URL = "ws://127.0.0.1:8765";
const MAX_PENDING = 300;
const MAX_SOCKET_BUFFER = 1_000_000;
const FLUSH_DELAY_MS = 300;
const sessions = new Map();

function sendPanel(tabId, message) {
    void chrome.runtime
        .sendMessage({ target: "panel", tabId, ...message })
        .catch(() => {});
}

class Session {
    constructor(tabId, { streamId, title, course, url, language }) {
        this.tabId = tabId;
        this.streamId = streamId;
        this.title = title || "";
        this.course = course || "";
        this.url = url || "";
        this.language = language || "en";
        this.sessionId = crypto.randomUUID();
        this.model = "";
        this.device = "";
        this.compute = "";
        this.clock = "";
        this.readySeen = false;
        this.stopping = false;
        this.socket = null;
        this.socketOpen = false;
        this.reconnectTimer = null;
        this.reconnectDelay = 1000;
        this.flushTimer = null;
        this.flushOnConnect = false;
        this.resetPanelOnReady = false;
        this.samplesSent = 0;
        this.droppedFrames = 0;
        this.pending = [];
        this.audioContext = null;
        this.source = null;
        this.playbackContext = null;
        this.playbackSource = null;
        this.playbackGain = null;
        this.playbackMuted = false;
        this.worklet = null;
        this.stream = null;
    }

    setPlaybackMuted(muted) {
        this.playbackMuted = Boolean(muted);
        if (this.playbackGain) this.playbackGain.gain.value = this.playbackMuted ? 0 : 1;
    }

    async start() {
        this.setPlaybackMuted(false);

        const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                mandatory: {
                    chromeMediaSource: "tab",
                    chromeMediaSourceId: this.streamId
                }
            },
            video: false
        });
        if (this.stopping) {
            stream.getTracks().forEach((track) => track.stop());
            return;
        }
        this.stream = stream;

        // Native-rate playback keeps stereo and full fidelity; capture uses its own 16 kHz context.
        this.playbackContext = new AudioContext();
        await this.playbackContext.resume();
        if (this.stopping) return;
        this.playbackSource = this.playbackContext.createMediaStreamSource(this.stream);
        this.playbackGain = this.playbackContext.createGain();
        this.playbackGain.gain.value = this.playbackMuted ? 0 : 1;
        this.playbackSource.connect(this.playbackGain);
        this.playbackGain.connect(this.playbackContext.destination);

        this.audioContext = new AudioContext({ sampleRate: 16000 });
        await this.audioContext.resume();
        if (this.stopping) return;
        this.source = this.audioContext.createMediaStreamSource(this.stream);

        const track = this.stream.getAudioTracks()[0];
        track.addEventListener("ended", () => {
            void this.stop({ type: "ENDED", message: "Tab audio ended" });
        });

        this.connectSocket();
        console.log(`EchoScribe capture started (tab ${this.tabId})`);
    }

    // Attached only after ready: a refused language must never produce PCM.
    async attachWorklet() {
        if (this.worklet || !this.audioContext || !this.source) return;

        await this.audioContext.audioWorklet.addModule("pcm-worklet.js");
        if (this.stopping || this.worklet || !this.audioContext || !this.source) return;

        this.worklet = new AudioWorkletNode(this.audioContext, "pcm-worklet", {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1
        });

        const mute = this.audioContext.createGain();
        mute.gain.value = 0;
        this.source.connect(this.worklet);
        this.worklet.connect(mute).connect(this.audioContext.destination);
        this.worklet.port.onmessage = (event) => this.sendPcm(event.data);
    }

    connectSocket() {
        if (this.stopping) return;
        const socket = new WebSocket(WS_URL);
        this.socket = socket;

        socket.addEventListener("open", () => {
            if (this.socket !== socket || this.stopping) {
                socket.close();
                return;
            }
            this.socketOpen = true;
            socket.send(
                JSON.stringify({
                    type: "start",
                    sessionId: this.sessionId,
                    title: this.title,
                    course: this.course,
                    url: this.url,
                    sampleRate: 16000,
                    language: this.language
                })
            );
            for (const chunk of this.pending.splice(0)) this.sendChunk(chunk);
            if (this.flushOnConnect) {
                this.flushOnConnect = false;
                this.sendFlush();
            }
            console.log(`EchoScribe server connected (tab ${this.tabId})`);
        });

        socket.addEventListener("message", async (event) => {
            if (this.socket !== socket) return;
            let data;
            try {
                data = JSON.parse(event.data);
            } catch {
                return;
            }

            if (data.type === "ready") {
                this.readySeen = true;
                this.reconnectDelay = 1000;
                this.language = data.language || this.language;
                this.model = data.model || "";
                this.device = data.device || "";
                this.compute = data.compute || "";
                this.clock = data.clock || "pending";
                try {
                    await this.attachWorklet();
                } catch (error) {
                    await this.stop({
                        type: "ERROR",
                        message: `Audio worklet failed: ${error.message}`
                    });
                    return;
                }
                if (this.stopping) return;
                const reset = this.resetPanelOnReady;
                this.resetPanelOnReady = false;
                sendPanel(this.tabId, {
                    type: "STATUS",
                    state: "recording",
                    reset,
                    title: this.title,
                    course: this.course,
                    language: this.language,
                    model: this.model,
                    device: this.device,
                    compute: this.compute,
                    clock: this.clock
                });
                console.log(
                    "EchoScribe server ready:",
                    this.model,
                    this.device,
                    data.resumed ? "(resumed)" : ""
                );
            } else if (data.type === "segment") {
                if (data.clock) this.clock = data.clock;
                console.log(`[${data.start.toFixed(1)}s] ${data.text}`);
                sendPanel(this.tabId, {
                    type: "SEGMENT",
                    start: data.video ?? data.start,
                    text: data.text,
                    replayFrom: data.replayFrom
                });
            } else if (data.type === "error") {
                // After ready the only error is a failed transcription: the session is dead.
                await this.stop({
                    type: "ERROR",
                    message: data.message || "server error"
                });
            }
        });

        socket.addEventListener("close", () => {
            if (this.socket !== socket) return;
            this.socketOpen = false;
            if (this.stopping) return;
            if (!this.readySeen) {
                void this.stop({
                    type: "ERROR",
                    message: "Server unreachable at ws://127.0.0.1:8765"
                });
                return;
            }
            this.scheduleReconnect();
        });

        socket.addEventListener("error", () => {
            // close follows; an initial failure is reported there.
            if (this.socket === socket && this.readySeen) this.scheduleReconnect();
        });
    }

    scheduleReconnect() {
        if (this.stopping || this.reconnectTimer) return;
        if (this.socket && this.socket.readyState !== WebSocket.CLOSED) return;

        sendPanel(this.tabId, {
            type: "STATUS",
            state: "reconnecting",
            title: this.title,
            course: this.course,
            language: this.language,
            model: this.model,
            device: this.device,
            compute: this.compute,
            clock: this.clock
        });
        console.warn(
            `EchoScribe tab ${this.tabId} server offline; retrying in ${this.reconnectDelay}ms`
        );

        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10000);
            this.connectSocket();
        }, this.reconnectDelay);
    }

    // Clock frames ride the audio clock; while audio is queued the anchor would point
    // at samples the server has not received yet, so those readings are dropped.
    sendClock({ position, paused, rate }) {
        if (this.stopping) return;
        if (
            !this.socketOpen ||
            this.socket?.readyState !== WebSocket.OPEN ||
            this.pending.length > 0
        ) {
            return;
        }
        this.socket.send(
            JSON.stringify({
                type: "clock",
                video: position,
                audio: this.samplesSent / 16000,
                paused: Boolean(paused),
                rate
            })
        );
    }

    sendChunk(chunk) {
        this.socket.send(chunk);
        this.samplesSent += chunk.byteLength / 2;
    }

    sendFlush() {
        if (this.stopping) return;
        if (!this.socketOpen || this.socket?.readyState !== WebSocket.OPEN) {
            this.flushOnConnect = true;
            return;
        }
        if (this.pending.length > 0 || this.socket.bufferedAmount >= MAX_SOCKET_BUFFER) {
            this.flushTimer = setTimeout(() => {
                this.flushTimer = null;
                this.sendFlush();
            }, FLUSH_DELAY_MS);
            return;
        }
        this.socket.send(JSON.stringify({ type: "flush" }));
    }

    onVideoEnded() {
        console.log(`EchoScribe video ended (tab ${this.tabId})`);
        if (this.flushTimer) clearTimeout(this.flushTimer);
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            this.sendFlush();
        }, FLUSH_DELAY_MS);
    }

    rotate({ title, course, url }) {
        if (this.stopping) return;

        const oldSocket = this.socket;
        this.socket = null;
        this.socketOpen = false;
        this.readySeen = false;

        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        this.flushOnConnect = false;
        this.reconnectDelay = 1000;

        this.title = title || this.title;
        this.course = course ?? this.course;
        this.url = url || this.url;
        this.sessionId = crypto.randomUUID();
        this.clock = "pending";
        this.pending = [];
        this.samplesSent = 0;
        this.droppedFrames = 0;
        this.resetPanelOnReady = true;

        if (oldSocket) {
            if (oldSocket.readyState === WebSocket.OPEN) {
                try {
                    oldSocket.send(JSON.stringify({ type: "stop" }));
                } catch {
                    // socket closed mid-send
                }
            }
            oldSocket.close();
        }

        console.log(`EchoScribe rotating session for tab ${this.tabId}: ${this.title}`);
        this.connectSocket();
    }

    sendPcm(buffer) {
        if (this.stopping) return;
        if (this.socketOpen && this.socket?.readyState === WebSocket.OPEN) {
            while (this.pending.length > 0 && this.socket.bufferedAmount < MAX_SOCKET_BUFFER) {
                this.sendChunk(this.pending.shift());
            }

            if (this.pending.length === 0 && this.socket.bufferedAmount < MAX_SOCKET_BUFFER) {
                this.sendChunk(buffer);
                return;
            }
        }

        if (this.pending.length >= MAX_PENDING) {
            this.pending.shift();
            this.droppedFrames += 1;
            if (this.droppedFrames === 1) {
                console.warn(`EchoScribe tab ${this.tabId} queue full; dropping oldest audio`);
            }
        }
        this.pending.push(buffer);
    }

    info() {
        return {
            title: this.title,
            course: this.course,
            muted: this.playbackMuted
        };
    }

    async stop(reason = {}) {
        if (this.stopping) return;
        this.stopping = true;
        if (sessions.get(this.tabId) === this) sessions.delete(this.tabId);

        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        this.flushOnConnect = false;

        this.worklet?.disconnect();
        this.source?.disconnect();
        this.playbackGain?.disconnect();
        this.playbackSource?.disconnect();
        this.stream?.getTracks().forEach((track) => track.stop());

        const socket = this.socket;
        this.socket = null;
        this.socketOpen = false;
        if (socket) {
            if (socket.readyState === WebSocket.OPEN) {
                try {
                    socket.send(JSON.stringify({ type: "stop" }));
                } catch {
                    // socket closed mid-send
                }
            }
            socket.close();
        }

        for (const context of [this.audioContext, this.playbackContext]) {
            if (!context) continue;
            try {
                await context.close();
            } catch {
                // already closed
            }
        }

        this.worklet = null;
        this.source = null;
        this.audioContext = null;
        this.playbackGain = null;
        this.playbackSource = null;
        this.playbackContext = null;
        this.stream = null;

        const isError = reason.type === "ERROR";
        sendPanel(this.tabId, {
            type: "STATUS",
            state: isError ? "error" : "idle",
            message: reason.message || ""
        });

        try {
            await chrome.runtime.sendMessage({
                target: "background",
                type: isError ? "ERROR" : "STOPPED",
                tabId: this.tabId,
                message: reason.message || ""
            });
        } catch {
            // service worker may be restarting
        }

        console.log(`EchoScribe capture stopped (tab ${this.tabId})`);
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.target !== "offscreen") return;
    const tabId = message.tabId ?? sender.tab?.id;

    if (message.type === "START") {
        if (tabId == null) {
            sendResponse({ ok: false, error: "No tab id" });
            return;
        }
        if (sessions.has(tabId)) {
            sendResponse({ ok: false, error: "Capture is already running in this tab" });
            return;
        }
        const session = new Session(tabId, message);
        sessions.set(tabId, session);
        void session.start().catch((error) => {
            void session.stop({ type: "ERROR", message: error.message || String(error) });
        });
        sendResponse({ ok: true });
    } else if (message.type === "STOP") {
        const session = tabId == null ? null : sessions.get(tabId);
        if (session) void session.stop();
    } else if (message.type === "INFO") {
        // Offscreen documents only get chrome.runtime, so the panel asks here.
        const session = tabId == null ? null : sessions.get(tabId);
        sendResponse(session ? session.info() : {});
    } else if (message.type === "MUTE") {
        const session = tabId == null ? null : sessions.get(tabId);
        if (session) session.setPlaybackMuted(message.muted);
        sendResponse({ muted: Boolean(session?.playbackMuted) });
    } else if (message.type === "STATE") {
        if (message.tabId != null) {
            sendResponse({ capturing: sessions.has(message.tabId) });
        } else {
            sendResponse({ count: sessions.size, tabs: [...sessions.keys()] });
        }
    } else if (message.type === "VIDEO_CLOCK") {
        if (tabId == null) return;
        sessions.get(tabId)?.sendClock(message);
    } else if (message.type === "VIDEO_ENDED") {
        if (tabId == null) return;
        sessions.get(tabId)?.onVideoEnded();
    } else if (message.type === "ROTATE") {
        if (tabId == null) return;
        sessions.get(tabId)?.rotate(message);
    }
});
