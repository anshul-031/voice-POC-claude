/* eslint-disable max-lines */
import { GoogleGenAI, Modality } from '@google/genai';
import {
  getTranscriptText,
  logGenerationComplete,
  logMessageEnvelope,
  logModelAudioChunk,
  logSlowModelAudioRelay,
  logTranscriptMilestone,
  logTranscriptPayload,
  logTurnComplete,
  recordModelAudioChunk,
  shouldLogChunkProgress,
} from './geminiLiveLogging.js';
import { closeGeminiSession, sendAudioToGemini, sendTextToGemini } from './geminiLiveTransport.js';
import { GeminiKeyManager } from './geminiKeyManager.js';
import { AUDIO_CONFIG, LIVE_CALL } from '../types/index.js';
import type { AudioChunkMetrics, GeminiSession, Transcript } from '../types/index.js';
import type {
  CreateSessionCallbacks,
  GeminiMessage,
  GeminiServerContent,
  GeminiTurnPart,
} from '../types/geminiLive.js';
import logger from '../utils/logger.js';

type AudioCallback = NonNullable<CreateSessionCallbacks['onAudio']>;

class GeminiLiveService {
  public keyManager: GeminiKeyManager;
  private clients: Map<string, GoogleGenAI>;
  /** @internal */
  public sessions: Map<string, GeminiSession>;

  constructor(keyManager?: GeminiKeyManager) {
    this.keyManager =
      keyManager || new GeminiKeyManager(process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEYS);
    if (!this.keyManager.hasKeys()) throw new Error('GEMINI_API_KEY is not defined');
    this.clients = new Map<string, GoogleGenAI>();
    for (const key of this.keyManager.getKeys()) {
      this.clients.set(key, new GoogleGenAI({ apiKey: key }));
    }
    this.sessions = new Map<string, GeminiSession>();
    logger.info('GeminiLive Service initialized', {
      keyCount: this.keyManager.getKeyCount(),
    });
  }

  private _getClientForKey(key: string): GoogleGenAI {
    let client = this.clients.get(key);
    if (!client) {
      client = new GoogleGenAI({ apiKey: key });
      this.clients.set(key, client);
    }
    return client;
  }

  private _resolveModel(modelName?: string): string {
    const model = modelName || AUDIO_CONFIG.DEFAULT_MODEL;
    const supportedLiveModels = [
      'gemini-4-live',
      'gemini-3.8-live',
      'gemini-3.8-live-extended-thinking',
      'gemini-2.5-flash-native-audio-latest',
      'gemini-3.1-flash-live-preview',
      'gemini-2.5-flash-native-audio-preview-12-2025',
      'gemini-2.5-flash-native-audio-preview-09-2025',
      'gemini-2.0-flash',
      'gemini-2.0-flash-exp',
    ];
    if (supportedLiveModels.includes(model)) return model;
    logger.warn('Model does not support Gemini Live API, falling back to default', {
      requested: model,
      fallback: AUDIO_CONFIG.DEFAULT_MODEL,
    });
    return AUDIO_CONFIG.DEFAULT_MODEL;
  }

  private _buildConfig(voice: string, systemPrompt?: string, model?: string): Record<string, unknown> {
    const config: Record<string, unknown> = {
      responseModalities: [Modality.AUDIO],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      realtimeInputConfig: {
        automaticActivityDetection: {
          startOfSpeechSensitivity: LIVE_CALL.VAD_START_SENSITIVITY,
          endOfSpeechSensitivity: LIVE_CALL.VAD_END_SENSITIVITY,
          prefixPaddingMs: LIVE_CALL.VAD_PREFIX_PADDING_MS,
          silenceDurationMs: LIVE_CALL.VAD_SILENCE_DURATION_MS,
        },
      },
      inputAudioTranscription: { enabled: true },
      outputAudioTranscription: { enabled: true },
    };
    if (systemPrompt) config.systemInstruction = systemPrompt;
    if (model?.includes(AUDIO_CONFIG.EXTENDED_THINKING_MODEL_SUBSTRING)) {
      config.thinkingConfig = { thinkingLevel: AUDIO_CONFIG.EXTENDED_THINKING_LEVEL };
    }
    return config;
  }

  private _toGeminiMessage(message: unknown): GeminiMessage {
    if (!message || typeof message !== 'object') return {};
    return message as GeminiMessage;
  }

  async createSession(sessionId: string, callbacks: CreateSessionCallbacks): Promise<void> {
    const {
      systemPrompt,
      voiceName,
      modelName,
      correlationId,
      onAudio,
      onTranscript,
      onTurnComplete,
      onInterrupted,
      onError,
      onClose,
    } = callbacks;
    try {
      const keySelection = this.keyManager.getNextKey();
      const aiClient = this._getClientForKey(keySelection.key);
      const model = this._resolveModel(modelName);
      const voice = voiceName || 'Puck';
      const config = this._buildConfig(voice, systemPrompt, model);

      logger.info('Creating Gemini Live session', {
        sessionId,
        model,
        voice,
        systemPromptChars: (systemPrompt || '').length,
        keyIndex: keySelection.index,
        keyCount: keySelection.total,
        correlationId,
      });
      logger.info('Applied Gemini Live first-turn tuning', {
        sessionId,
        startSensitivity: LIVE_CALL.VAD_START_SENSITIVITY,
        endSensitivity: LIVE_CALL.VAD_END_SENSITIVITY,
        prefixPaddingMs: LIVE_CALL.VAD_PREFIX_PADDING_MS,
        silenceDurationMs: LIVE_CALL.VAD_SILENCE_DURATION_MS,
        correlationId,
      });

      const startTime = Date.now();
      logger.debug('Connecting to Gemini Live API', {
        sessionId,
        model,
        keyIndex: keySelection.index,
        correlationId,
      });

      const session = await aiClient.live.connect({
        model,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: config as any,
        callbacks: {
          onopen: () => {
            logger.info('Gemini Live session opened', {
              sessionId,
              elapsedMs: Date.now() - startTime,
              correlationId,
            });
          },
          onmessage: (message: unknown) => {
            this._handleMessage(
              sessionId, message, onAudio, onTranscript, onTurnComplete, onInterrupted,
            );
          },
          onerror: (error: unknown) => {
            const errorMsg = error instanceof Error
              ? error.message
              : (typeof error === 'object' && error !== null
                ? JSON.stringify(error)
                : String(error || 'Unknown Gemini error'));
            logger.error('Gemini Live session error', {
              sessionId,
              error: errorMsg,
              errorType: typeof error,
              stack: error instanceof Error ? error.stack : undefined,
              correlationId,
            });
            if (onError) onError(new Error(errorMsg));
          },
          onclose: (event: { reason?: string; code?: number }) => {
            logger.info('Gemini Live session closed', {
              sessionId,
              reason: event?.reason || event?.code || 'unknown',
              correlationId,
            });
            this.sessions.delete(sessionId);
            if (onClose) onClose(event);
          },
        },
      });

      this.sessions.set(sessionId, {
        session,
        voiceName: voice,
        model,
        correlationId,
        keyIndex: keySelection.index,
        startTime,
        audioChunksSent: 0, audioChunksReceived: 0,
        audioBytesSent: 0, audioSamplesSent: 0,
        audioBytesReceived: 0, audioSamplesReceived: 0,
        audioSendFailures: 0, audioSendInFlight: 0,
        maxAudioSendInFlight: 0, maxAudioSendLatencyMs: 0,
        maxAudioInterArrivalMs: 0,
      });
      logger.debug('Gemini Live session registered', { sessionId, correlationId });
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.error('Failed to create Gemini Live session', {
        sessionId,
        error: errMsg,
        stack: error instanceof Error ? error.stack : undefined,
        correlationId,
      });
      throw error;
    }
  }

  private _handleMessage(
    sessionId: string,
    message: unknown,
    onAudio?: AudioCallback,
    onTranscript?: (transcript: Transcript) => void,
    onTurnComplete?: () => void,
    onInterrupted?: () => void,
  ): void {
    const payload = this._toGeminiMessage(message);
    logMessageEnvelope(sessionId, payload);
    if (!this.sessions.has(sessionId)) return;

    if (payload.serverContent) {
      this._processServerContent(
        sessionId, payload.serverContent, onAudio, onTranscript, onTurnComplete, onInterrupted,
      );
    }
    if (payload.data && !payload.serverContent) this._processDirectAudio(sessionId, payload.data, onAudio);
    if (payload.setupComplete) logger.info('Gemini setup complete', { sessionId });
  }

  private _processServerContent(
    sessionId: string,
    content: GeminiServerContent,
    onAudio?: AudioCallback,
    onTranscript?: (transcript: Transcript) => void,
    onTurnComplete?: () => void,
    onInterrupted?: () => void,
  ): void {
    const entry = this.sessions.get(sessionId);

    if (content.modelTurn?.parts) {
      this._processModelTurnParts(
        sessionId, content.modelTurn.parts, onAudio, onTranscript,
        content.outputTranscription == null,
      );
    }

    // Transcription chunks in this envelope belong to the turn that is about to close.
    this._processServerTranscriptions(sessionId, content, onTranscript);

    if (content.generationComplete) logGenerationComplete(sessionId, entry);
    if (content.turnComplete) {
      logTurnComplete(sessionId, entry);
      if (onTurnComplete) onTurnComplete();
    }

    if (content.interrupted) {
      logger.info('Model interrupted', { sessionId });
      if (onInterrupted) onInterrupted();
    }
  }

  private _processServerTranscriptions(
    sessionId: string,
    content: GeminiServerContent,
    onTranscript?: (transcript: Transcript) => void,
  ): void {
    if (content.inputTranscription !== undefined && content.inputTranscription !== null) {
      this._processTranscription(sessionId, content.inputTranscription, 'user', onTranscript);
    }
    if (content.outputTranscription !== undefined && content.outputTranscription !== null) {
      this._processTranscription(sessionId, content.outputTranscription, 'model', onTranscript);
    }
  }

  private _processModelTurnParts(
    sessionId: string,
    parts: GeminiTurnPart[],
    onAudio?: AudioCallback,
    onTranscript?: (transcript: Transcript) => void,
    emitTextTranscript = true,
  ): void {
    for (const part of parts) {
      if (part.inlineData?.mimeType?.startsWith('audio/') && part.inlineData.data) {
        this._processDirectAudio(sessionId, part.inlineData.data, onAudio);
      }
      if (emitTextTranscript && part.text && onTranscript) {
        onTranscript({ role: 'model', text: part.text });
      }
    }
  }

  private _processTranscription(
    sessionId: string,
    transcription: unknown,
    role: 'user' | 'model',
    onTranscript?: (transcript: Transcript) => void,
  ): void {
    const entry = this.sessions.get(sessionId);
    const now = Date.now();
    const finalMsg = getTranscriptText(transcription);

    logTranscriptMilestone(sessionId, entry, role, now);
    logTranscriptPayload(sessionId, role, finalMsg);
    if (onTranscript) onTranscript({ role, text: finalMsg });
  }

  private _processDirectAudio(sessionId: string, data: string, onAudio?: AudioCallback): void {
    const entry = this.sessions.get(sessionId);
    const now = Date.now();
    const audioMetrics = recordModelAudioChunk(sessionId, entry, data, now);
    if (entry && shouldLogChunkProgress(entry.audioChunksReceived)) {
      logModelAudioChunk(sessionId, entry, audioMetrics);
    }

    const callbackStartedAt = Date.now();
    if (onAudio) onAudio(data, audioMetrics);
    const callbackLatencyMs = Date.now() - callbackStartedAt;
    logSlowModelAudioRelay(sessionId, entry, audioMetrics, callbackLatencyMs);
  }

  async sendAudio(sessionId: string, audioBase64: string, audioMetrics?: AudioChunkMetrics): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      logger.warn('Attempted to send audio for missing Gemini session', { sessionId });
      return;
    }

    await sendAudioToGemini(sessionId, entry, audioBase64, audioMetrics);
  }

  async sendText(sessionId: string, text: string, reason = 'client-message'): Promise<boolean> {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      logger.warn('Attempted to send text for missing Gemini session', { sessionId, reason });
      return false;
    }

    return sendTextToGemini(sessionId, entry, text, reason);
  }

  async closeSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    await closeGeminiSession(sessionId, entry);
    this.sessions.delete(sessionId);
  }

  public hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }
}

const geminiLiveService = new GeminiLiveService();
export default geminiLiveService;
