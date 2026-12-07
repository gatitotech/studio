import { ToolError } from '../tools/errors.js';
import { randomId, truncate } from '../shared/util.js';
import { chatTimeoutMsFromConfig } from '../cli/config.js';
import { formatStepSummary, formatSequenceSummary } from './grid.js';
import { createComputerTool } from './index.js';

const DEFAULT_MAX_SPECIALIST_STEPS = 20;
const HARD_MAX_SPECIALIST_STEPS = 40;
const DEFAULT_MAX_SCREENSHOTS_IN_HISTORY = 3;

function safeParseJson(raw) {
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return null;
  }
}

export function pruneScreenshotHistory(messages, maxImages = DEFAULT_MAX_SCREENSHOTS_IN_HISTORY) {
  const list = Array.isArray(messages) ? messages : [];
  const keepLimit = Math.max(0, Math.trunc(Number(maxImages) || 0));
  const imageLocations = [];

  for (let msgIdx = 0; msgIdx < list.length; msgIdx += 1) {
    const content = list[msgIdx]?.content;
    if (!Array.isArray(content)) continue;
    for (let partIdx = 0; partIdx < content.length; partIdx += 1) {
      if (content[partIdx]?.type === 'image_url') {
        imageLocations.push(`${msgIdx}:${partIdx}`);
      }
    }
  }

  if (imageLocations.length <= keepLimit) return list;
  const keepStart = imageLocations.length - keepLimit;
  const keepSet = new Set(imageLocations.slice(keepStart));

  return list.map((msg, msgIdx) => {
    if (!Array.isArray(msg?.content)) return msg;
    let changed = false;
    const nextContent = msg.content.map((part, partIdx) => {
      if (part?.type !== 'image_url') return part;
      if (keepSet.has(`${msgIdx}:${partIdx}`)) return part;
      changed = true;
      return { type: 'text', text: '[Earlier screenshot omitted to save context]' };
    });
    return changed ? { ...msg, content: nextContent } : msg;
  });
}

function buildWorkerToolDefinitions(computerTool) {
  return [
    {
      type: 'function',
      function: {
        name: computerTool.name,
        description: computerTool.description,
        parameters: computerTool.parameters,
      },
    },
    {
      type: 'function',
      function: {
        name: 'report_progress',
        description: 'Send a short progress update to the parent orchestrator and user while continuing work.',
        parameters: {
          type: 'object',
          properties: {
            message: {
              type: 'string',
              description: 'Concise milestone or observation (1–2 sentences).',
            },
          },
          required: ['message'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ask_parent',
        description: [
          'Pause and ask the parent Gatita orchestrator a question when you need information, decisions, credentials, workspace/file/bash work, or help with an unexpected popup or denied action.',
          'Your session stays intact and resumes immediately when the parent replies.',
        ].join(' '),
        parameters: {
          type: 'object',
          properties: {
            question: {
              type: 'string',
              description: 'Clear question or request for the parent orchestrator.',
            },
            reason: {
              type: 'string',
              description: 'Why you need input or what happened on screen.',
            },
            options: {
              type: 'array',
              description: 'Optional suggested choices for the parent.',
              items: { type: 'string' },
            },
            include_screenshot: {
              type: 'boolean',
              description: 'Attach the latest captured desktop screenshot for the parent (default true).',
            },
          },
          required: ['question'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'finish_task',
        description: 'Finish the delegated computer-use task and return the final outcome to the parent orchestrator.',
        parameters: {
          type: 'object',
          properties: {
            status: {
              type: 'string',
              enum: ['completed', 'blocked', 'failed'],
              description: 'Final outcome of the delegated UI task.',
            },
            summary: {
              type: 'string',
              description: 'Concise summary of what was accomplished, observed, or why it stopped.',
            },
            extracted_data: {
              description: 'Optional structured data, values, URLs, or text read from the screen.',
            },
            include_screenshot: {
              type: 'boolean',
              description: 'Attach the latest captured desktop screenshot for the parent (default true).',
            },
          },
          required: ['status', 'summary'],
          additionalProperties: false,
        },
      },
    },
  ];
}

function formatDesktopEnvironment(info) {
  if (!info || typeof info !== 'object') return '';
  const p = info.primaryBounds || {};
  const v = info.virtualBounds || {};
  const osLabel = info.platform === 'darwin'
    ? 'macOS'
    : info.platform === 'linux'
      ? `Linux (${info.sessionType || 'x11'})`
      : 'Windows';
  const mod = info.primaryModifier || (info.platform === 'darwin' ? 'CMD' : 'CTRL');
  const lines = [
    '<desktop_environment>',
    `OS: ${osLabel} | Primary shortcut modifier: ${mod}`,
    `Primary screen: ${p.width || '?'}x${p.height || '?'} at (${p.left ?? 0},${p.top ?? 0})${info.scale && info.scale !== 1 ? ` @${info.scale}x` : ''}`,
    `Virtual desktop: ${v.width || '?'}x${v.height || '?'} at (${v.left ?? 0},${v.top ?? 0})`,
    `Cursor: (${info.cursorX ?? '?'},${info.cursorY ?? '?'})`,
  ];
  if (info.activeWindow?.title) lines.push(`Active window: ${info.activeWindow.title}`);
  if (Array.isArray(info.monitors) && info.monitors.length > 1) {
    lines.push(`Monitors (${info.monitors.length}): ${info.monitors.map((m) => `#${m.index}:${m.width}x${m.height}@(${m.left},${m.top})`).join(', ')}`);
  }
  lines.push('</desktop_environment>');
  return lines.join('\n');
}

function formatTaskPrompt(task, context = '', envBlock = '') {
  const parts = [];
  if (envBlock) parts.push(envBlock);
  parts.push(`Task from parent orchestrator:\n${String(task || '').trim()}`);
  const extra = String(context || '').trim();
  if (extra) parts.push(`Additional context:\n${extra}`);
  return parts.join('\n\n');
}

function formatParentReply(message, context = '') {
  const parts = [`Parent orchestrator reply:\n${String(message || '').trim()}`];
  const extra = String(context || '').trim();
  if (extra) parts.push(`Updated context:\n${extra}`);
  return parts.join('\n\n');
}

function summarizeComputerArgs(args) {
  if (args?.action === 'sequence') return formatSequenceSummary(args.steps);
  return formatStepSummary(args);
}

function addUsage(target, delta) {
  if (!delta) return;
  const prompt = Math.max(0, Number(delta.promptTokens || 0));
  const completion = Math.max(0, Number(delta.completionTokens || 0));
  const total = Math.max(0, Number(delta.totalTokens || 0) || (prompt + completion));
  target.promptTokens += prompt;
  target.completionTokens += completion;
  target.totalTokens += total;
}

export function createComputerAgentManager({ computer, config, api = null, getApi = null }) {
  const sessions = new Map();
  const computerTool = createComputerTool({ computer });
  const workerToolDefs = buildWorkerToolDefinitions(computerTool);

  const ensureAvailable = () => {
    if (!computer?.available) {
      throw new ToolError('computer_unsupported', 'Computer use is not available on this platform.');
    }
    if (!config?.computerUse) {
      throw new ToolError('computer_disabled', 'Computer use is off. Run /computer on to enable it.');
    }
  };

  const resolveApi = () => {
    const activeApi = typeof getApi === 'function' ? getApi() : api;
    if (!activeApi || typeof activeApi.streamComputerChat !== 'function') {
      throw new ToolError('computer_unavailable', 'Computer use client connection is not ready.');
    }
    return activeApi;
  };

  const emitSafe = (onEvent, event) => {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(event);
    } catch {
      // Renderer callbacks must not break the worker loop.
    }
  };

  const createSession = ({ sessionId, task, chatId }) => ({
    id: sessionId || randomId('cu'),
    chatId: chatId || null,
    task: String(task || '').trim(),
    status: 'active',
    steps: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    progress: [],
    messages: [],
    lastScreenshot: null,
    lastSummary: '',
    pendingParentCall: null,
    pendingDeferredCalls: [],
    pendingQueuedImages: [],
    totalUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  });

  const flushPendingReplyState = (session, replyContent) => {
    const pendingId = session.pendingParentCall.toolCallId;
    session.pendingParentCall = null;
    session.messages.push({
      role: 'tool',
      tool_call_id: pendingId,
      content: replyContent,
    });
    for (const deferredId of session.pendingDeferredCalls || []) {
      session.messages.push({
        role: 'tool',
        tool_call_id: deferredId,
        content: 'Deferred while waiting for parent reply; re-issue if still needed.',
      });
    }
    session.pendingDeferredCalls = [];
    if (session.pendingQueuedImages?.length) {
      session.messages.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Screenshot captured before pausing for parent input.' },
          ...session.pendingQueuedImages.map((img) => ({
            type: 'image_url',
            image_url: { url: typeof img === 'string' ? img : img.url, detail: 'high' },
          })),
        ],
      });
      session.pendingQueuedImages = [];
    }
  };

  const buildPayloadOutput = (payload) => JSON.stringify(payload, null, 2);

  async function runSessionLoop(session, {
    maxSteps = DEFAULT_MAX_SPECIALIST_STEPS,
    signal,
    approve,
    onEvent,
  }) {
    const activeApi = resolveApi();
    const limit = Math.max(1, Math.min(HARD_MAX_SPECIALIST_STEPS, Math.trunc(Number(maxSteps) || DEFAULT_MAX_SPECIALIST_STEPS)));
    const turnUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let turnSteps = 0;
    let emptyRetries = 0;
    session.status = 'running';

    try {
      computer.setActive?.(true, { sessionId: session.id, task: session.task });

      while (turnSteps < limit) {
      if (signal?.aborted) {
        session.status = 'aborted';
        session.updatedAt = Date.now();
        throw new ToolError('aborted', 'Computer use task was cancelled.');
      }

      turnSteps += 1;
      session.steps += 1;
      session.updatedAt = Date.now();

      const prunedMessages = pruneScreenshotHistory(session.messages, DEFAULT_MAX_SCREENSHOTS_IN_HISTORY);
      let streamResult;
      try {
        streamResult = await activeApi.streamComputerChat({
          messages: prunedMessages,
          tools: workerToolDefs,
          sessionId: session.chatId || session.id,
          autoUnlock: Boolean(config?.autoUnlockModels),
          signal,
          timeoutMs: chatTimeoutMsFromConfig(config),
          onEvent: (event, data) => {
            if (event === 'notice' && data?.message) {
              emitSafe(onEvent, { type: 'notice', message: String(data.message), code: data.code });
            }
          },
        });
      } catch (error) {
        if (error?.code === 'aborted' || signal?.aborted) {
          session.status = 'aborted';
          session.updatedAt = Date.now();
          throw new ToolError('aborted', 'Computer use task was cancelled.');
        }
        session.status = 'failed';
        session.updatedAt = Date.now();
        throw new ToolError(
          String(error?.code || 'computer_failed'),
          String(error?.message || 'The computer-use model failed to respond.'),
        );
      }

      addUsage(session.totalUsage, streamResult?.usage);
      addUsage(turnUsage, streamResult?.usage);
      if (streamResult?.usage) {
        emitSafe(onEvent, {
          type: 'computer_usage',
          sessionId: session.id,
          usage: streamResult.usage,
          totals: { ...session.totalUsage },
        });
      }

      const toolCalls = Array.isArray(streamResult?.toolCalls) ? streamResult.toolCalls : [];
      const assistantMsg = {
        role: 'assistant',
        content: streamResult?.text || (toolCalls.length ? '' : ''),
      };
      if (toolCalls.length) assistantMsg.tool_calls = toolCalls;
      if (assistantMsg.content || assistantMsg.tool_calls) {
        session.messages.push(assistantMsg);
      }

      if (!toolCalls.length) {
        const text = String(streamResult?.text || '').trim();
        if (!text) {
          if (emptyRetries < 1) {
            emptyRetries += 1;
            session.messages.push({
              role: 'user',
              content: 'Call a tool (`computer`, `ask_parent`, or `finish_task`) rather than returning an empty reply.',
            });
            continue;
          }
          session.status = 'failed';
          session.lastSummary = 'Computer specialist returned an empty response.';
          session.updatedAt = Date.now();
          const payload = {
            status: 'failed',
            session_id: session.id,
            summary: session.lastSummary,
            steps: session.steps,
            progress: [...session.progress],
          };
          return {
            title: 'Computer task failed',
            output: buildPayloadOutput(payload),
            isError: true,
            images: session.lastScreenshot ? [session.lastScreenshot] : [],
            meta: { sessionId: session.id, status: session.status, steps: turnSteps, usage: turnUsage },
          };
        }

        session.status = 'completed';
        session.lastSummary = text;
        session.updatedAt = Date.now();
        const payload = {
          status: 'completed',
          session_id: session.id,
          summary: text,
          steps: session.steps,
          progress: [...session.progress],
        };
        return {
          title: 'Computer task completed',
          output: buildPayloadOutput(payload),
          images: session.lastScreenshot ? [session.lastScreenshot] : [],
          meta: { sessionId: session.id, status: session.status, steps: turnSteps, usage: turnUsage },
        };
      }

      emptyRetries = 0;
      const queuedImageUrls = [];

      for (let idx = 0; idx < toolCalls.length; idx += 1) {
        const call = toolCalls[idx];
        const callId = String(call.id || randomId('cu_call'));
        const name = String(call.function?.name || '');
        const parsedArgs = safeParseJson(call.function?.arguments);

        if (!parsedArgs) {
          session.messages.push({
            role: 'tool',
            tool_call_id: callId,
            content: 'Error: Tool call arguments were not valid JSON.',
          });
          continue;
        }

        if (name === 'report_progress') {
          const msg = String(parsedArgs.message || '').trim();
          if (msg) {
            session.progress.push(msg);
            if (session.progress.length > 30) session.progress.shift();
            emitSafe(onEvent, {
              type: 'notice',
              message: `Computer specialist: ${truncate(msg, 180)}`,
              sessionId: session.id,
            });
          }
          session.messages.push({
            role: 'tool',
            tool_call_id: callId,
            content: 'Progress recorded. Continue.',
          });
          continue;
        }

        if (name === 'ask_parent') {
          const question = String(parsedArgs.question || '').trim() || 'Need input from the parent orchestrator.';
          const reason = String(parsedArgs.reason || '').trim();
          const options = Array.isArray(parsedArgs.options)
            ? parsedArgs.options.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 10)
            : [];
          const includeShot = parsedArgs.include_screenshot !== false;

          session.status = 'waiting_parent';
          session.pendingParentCall = {
            toolCallId: callId,
            question,
            reason,
            options,
            askedAt: Date.now(),
          };
          // Preserve any trailing tool calls from the same assistant turn so reply()
          // inserts tool responses before sending the next API request.
          session.pendingDeferredCalls = toolCalls.slice(idx + 1).map((trailing, offset) => (
            String(trailing.id || randomId(`cu_defer_${offset}`))
          ));
          session.pendingQueuedImages = queuedImageUrls;
          session.updatedAt = Date.now();

          emitSafe(onEvent, {
            type: 'notice',
            message: `Computer specialist asked parent: ${truncate(question, 160)}`,
            sessionId: session.id,
          });

          const payload = {
            status: 'needs_parent_input',
            session_id: session.id,
            question,
            ...(reason ? { reason } : {}),
            ...(options.length ? { options } : {}),
            steps: session.steps,
            progress: [...session.progress],
            next: `Call computer_use with action="reply", session_id="${session.id}", and your response in message.`,
          };
          return {
            title: 'Computer specialist asked parent',
            output: buildPayloadOutput(payload),
            images: includeShot && session.lastScreenshot ? [session.lastScreenshot] : [],
            meta: {
              sessionId: session.id,
              status: session.status,
              steps: turnSteps,
              usage: turnUsage,
              needsParentInput: true,
            },
          };
        }

        if (name === 'finish_task') {
          const status = ['completed', 'blocked', 'failed'].includes(parsedArgs.status)
            ? parsedArgs.status
            : 'completed';
          const summary = String(parsedArgs.summary || '').trim() || `Computer task ${status}.`;
          const includeShot = parsedArgs.include_screenshot !== false;

          session.messages.push({
            role: 'tool',
            tool_call_id: callId,
            content: 'Task finished.',
          });
          for (let restIdx = idx + 1; restIdx < toolCalls.length; restIdx += 1) {
            const trailingId = String(toolCalls[restIdx]?.id || randomId(`cu_skip_${restIdx}`));
            session.messages.push({
              role: 'tool',
              tool_call_id: trailingId,
              content: 'Skipped after finish_task.',
            });
          }

          session.status = status;
          session.lastSummary = summary;
          session.pendingParentCall = null;
          session.pendingDeferredCalls = [];
          session.updatedAt = Date.now();

          const payload = {
            status,
            session_id: session.id,
            summary,
            ...(parsedArgs.extracted_data !== undefined ? { extracted_data: parsedArgs.extracted_data } : {}),
            steps: session.steps,
            progress: [...session.progress],
          };
          return {
            title: status === 'completed'
              ? 'Computer task completed'
              : status === 'blocked'
                ? 'Computer task blocked'
                : 'Computer task failed',
            output: buildPayloadOutput(payload),
            isError: status === 'failed',
            images: includeShot && session.lastScreenshot ? [session.lastScreenshot] : [],
            meta: { sessionId: session.id, status, steps: turnSteps, usage: turnUsage },
          };
        }

        if (name === 'computer') {
          const summary = summarizeComputerArgs(parsedArgs);
          const subCall = {
            id: randomId('cu_step'),
            type: 'function',
            function: {
              name: 'computer',
              arguments: String(call.function?.arguments || '{}'),
            },
          };

          let approved = true;
          if (!config?.autoApprove?.computer) {
            if (typeof approve === 'function') {
              approved = await approve({
                tool: 'computer',
                group: 'computer',
                args: parsedArgs,
                summary,
                callId: subCall.id,
              });
            } else {
              approved = false;
            }
          }

          if (!approved) {
            const denialText = 'The user denied this computer action. Do not retry it; call ask_parent or finish_task with status="blocked".';
            session.messages.push({
              role: 'tool',
              tool_call_id: callId,
              content: denialText,
            });
            emitSafe(onEvent, {
              type: 'tool_result',
              call: subCall,
              tool: 'computer',
              result: { ok: false, isError: true, output: denialText, title: 'Denied computer', tool: 'computer' },
              durationMs: 0,
              subagent: 'gatita-computer',
              sessionId: session.id,
            });
            continue;
          }

          emitSafe(onEvent, {
            type: 'tool_start',
            call: subCall,
            tool: 'computer',
            args: parsedArgs,
            summary,
            subagent: 'gatita-computer',
            sessionId: session.id,
          });

          const stepStarted = Date.now();
          let stepResult;
          try {
            const rawResult = await computerTool.execute(parsedArgs);
            stepResult = {
              ok: !rawResult?.isError,
              isError: Boolean(rawResult?.isError),
              output: String(rawResult?.output || ''),
              title: rawResult?.title || 'computer',
              images: Array.isArray(rawResult?.images) ? rawResult.images : [],
              meta: rawResult?.meta,
              tool: 'computer',
            };
          } catch (error) {
            stepResult = {
              ok: false,
              isError: true,
              output: `Error: ${error?.publicMessage || error?.message || 'Computer action failed.'}`,
              title: `Failed ${parsedArgs.action || 'computer'}`,
              images: [],
              tool: 'computer',
            };
          }
          const durationMs = Date.now() - stepStarted;

          emitSafe(onEvent, {
            type: 'tool_result',
            call: subCall,
            tool: 'computer',
            result: stepResult,
            durationMs,
            subagent: 'gatita-computer',
            sessionId: session.id,
          });

          session.messages.push({
            role: 'tool',
            tool_call_id: callId,
            content: stepResult.output || (stepResult.ok ? 'Done.' : 'Error.'),
          });

          if (Array.isArray(stepResult.images) && stepResult.images.length) {
            const validImages = stepResult.images.filter((img) => typeof img?.dataUrl === 'string' && img.dataUrl.startsWith('data:image/'));
            if (validImages.length) {
              const latest = validImages[validImages.length - 1];
              session.lastScreenshot = { dataUrl: latest.dataUrl, mediaType: latest.mediaType || 'image/png' };
              for (const img of validImages) {
                queuedImageUrls.push({
                  url: img.dataUrl,
                  note: stepResult.output || '',
                });
              }
            }
          }
          continue;
        }

        session.messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: `Error: Unknown tool "${name}". Only computer, report_progress, ask_parent, and finish_task are available.`,
        });
      }

      if (queuedImageUrls.length) {
        const lastNote = queuedImageUrls[queuedImageUrls.length - 1]?.note;
        const headerText = lastNote
          ? `Latest screenshot (${lastNote}). Read exact nx/ny from the 4-edge 100..900 rulers; zoom with region if the target is small or crowded.`
          : 'Latest screenshot from computer tool. Inspect it carefully before your next action.';
        session.messages.push({
          role: 'user',
          content: [
            { type: 'text', text: headerText },
            ...queuedImageUrls.map((img) => ({
              type: 'image_url',
              image_url: { url: typeof img === 'string' ? img : img.url, detail: 'high' },
            })),
          ],
        });
      }
    }

    session.status = 'max_steps';
    session.updatedAt = Date.now();
    const payload = {
      status: 'max_steps',
      session_id: session.id,
      summary: `Reached ${limit} specialist steps in this turn without finish_task.`,
      steps: session.steps,
      progress: [...session.progress],
      next: `Call computer_use with action="reply", session_id="${session.id}", and instructions (e.g. "Continue") to grant more steps.`,
    };
    return {
      title: `Computer task paused after ${limit} steps`,
      output: buildPayloadOutput(payload),
      images: session.lastScreenshot ? [session.lastScreenshot] : [],
      meta: { sessionId: session.id, status: session.status, steps: turnSteps, usage: turnUsage },
    };
    } finally {
      computer.setActive?.(false, { sessionId: session.id });
    }
  }

  return {
    async runTask({
      task,
      context = '',
      sessionId = null,
      maxSteps = DEFAULT_MAX_SPECIALIST_STEPS,
      chatId = null,
      signal,
      approve,
      onEvent,
    } = {}) {
      ensureAvailable();
      const text = String(task || '').trim();
      if (!text) throw new ToolError('bad_arguments', 'computer_use action="run" requires a task description.');

      let session = sessionId ? sessions.get(String(sessionId).trim()) : null;
      let envBlock = '';
      if (!session) {
        session = createSession({ sessionId: sessionId ? String(sessionId).trim() : null, task: text, chatId });
        sessions.set(session.id, session);
        if (typeof computer.info === 'function') {
          try {
            const envInfo = await computer.info();
            envBlock = formatDesktopEnvironment(envInfo);
          } catch {
            // Non-fatal: screenshot also returns screen dimensions.
          }
        }
      } else if (chatId && !session.chatId) {
        session.chatId = chatId;
      }

      if (session.pendingParentCall) {
        flushPendingReplyState(session, formatTaskPrompt(text, context, envBlock));
      } else {
        session.messages.push({
          role: 'user',
          content: formatTaskPrompt(text, context, envBlock),
        });
      }

      return runSessionLoop(session, { maxSteps, signal, approve, onEvent });
    },

    async reply({
      sessionId,
      message,
      context = '',
      maxSteps = DEFAULT_MAX_SPECIALIST_STEPS,
      chatId = null,
      signal,
      approve,
      onEvent,
    } = {}) {
      ensureAvailable();
      const id = String(sessionId || '').trim();
      if (!id) throw new ToolError('bad_arguments', 'computer_use action="reply" requires session_id.');
      const session = sessions.get(id);
      if (!session) {
        throw new ToolError('not_found', `No active Computer Use session found for "${id}". Start one with action="run".`);
      }
      const replyText = String(message || '').trim();
      if (!replyText) throw new ToolError('bad_arguments', 'computer_use action="reply" requires message.');
      if (chatId && !session.chatId) session.chatId = chatId;

      const formatted = formatParentReply(replyText, context);
      if (session.pendingParentCall) {
        flushPendingReplyState(session, formatted);
      } else {
        session.messages.push({
          role: 'user',
          content: formatted,
        });
      }

      return runSessionLoop(session, { maxSteps, signal, approve, onEvent });
    },

    status(sessionId = null) {
      if (sessionId) {
        const id = String(sessionId).trim();
        const session = sessions.get(id);
        if (!session) throw new ToolError('not_found', `No Computer Use session found for "${id}".`);
        return {
          session_id: session.id,
          status: session.status,
          task: session.task,
          steps: session.steps,
          progress: [...session.progress],
          last_summary: session.lastSummary || null,
          pending_question: session.pendingParentCall ? session.pendingParentCall.question : null,
          usage: { ...session.totalUsage },
        };
      }
      return [...sessions.values()].map((session) => ({
        session_id: session.id,
        status: session.status,
        task: truncate(session.task, 120),
        steps: session.steps,
        pending_question: session.pendingParentCall ? session.pendingParentCall.question : null,
      }));
    },

    close(sessionId) {
      const id = String(sessionId || '').trim();
      if (!id) throw new ToolError('bad_arguments', 'computer_use action="close" requires session_id.');
      const deleted = sessions.delete(id);
      if (!deleted) throw new ToolError('not_found', `No Computer Use session found for "${id}".`);
      return { session_id: id, closed: true };
    },
  };
}

export function createComputerOrchestratorTool({ manager }) {
  return {
    name: 'computer_use',
    group: 'computer',
    noAutoBackground: true,
    description: [
      'Delegate graphical desktop automation to the dedicated Computer Use specialist model while you remain the orchestrator.',
      'Workflow:',
      '1. Call action="run" with a clear `task` and optional `context`. The specialist sees screenshots with the visual coordinate grid/rulers, drives mouse/keyboard/shortcuts/sequences, and reports milestones.',
      '2. If the specialist needs information, workspace/shell assistance, or a decision, it pauses and returns `status: "needs_parent_input"` with `session_id` and its `question`. Gather what it needs (or ask the user) and respond with action="reply", `session_id`, and `message` to resume its exact session.',
      '3. When it finishes or needs follow-up actions in the same desktop context, inspect the returned summary/extracted_data or send another action="reply". Use action="status" to check sessions or action="close" to release one.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['run', 'reply', 'status', 'close'],
          description: 'run a new task, reply to a paused/existing session, inspect status, or close a session.',
        },
        task: {
          type: 'string',
          description: 'Clear goal and success criteria for action="run".',
        },
        message: {
          type: 'string',
          description: 'Reply or follow-up instruction for action="reply".',
        },
        context: {
          type: 'string',
          description: 'Relevant workspace facts, file paths, credentials/URLs, or constraints.',
        },
        session_id: {
          type: 'string',
          description: 'Specialist session ID for action="reply", "status", or "close".',
        },
        max_steps: {
          type: 'integer',
          description: 'Maximum specialist turns for this invocation (1–40, default 20).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args = {}, execCtx = {}) {
      const action = String(args.action || 'run').trim();
      switch (action) {
        case 'run':
          return manager.runTask({
            task: args.task,
            context: args.context || '',
            sessionId: args.session_id || null,
            maxSteps: args.max_steps,
            chatId: execCtx.chatId || null,
            signal: execCtx.signal,
            approve: execCtx.approve,
            onEvent: execCtx.onEvent,
          });
        case 'reply':
          return manager.reply({
            sessionId: args.session_id,
            message: args.message,
            context: args.context || '',
            maxSteps: args.max_steps,
            chatId: execCtx.chatId || null,
            signal: execCtx.signal,
            approve: execCtx.approve,
            onEvent: execCtx.onEvent,
          });
        case 'status': {
          const info = manager.status(args.session_id || null);
          return {
            title: args.session_id ? `Computer session ${args.session_id}` : 'Computer Use sessions',
            output: JSON.stringify(info, null, 2),
          };
        }
        case 'close': {
          const closed = manager.close(args.session_id);
          return {
            title: `Closed computer session ${args.session_id}`,
            output: JSON.stringify(closed, null, 2),
          };
        }
        default:
          throw new ToolError('bad_arguments', `Unknown computer_use action: ${action}`);
      }
    },
  };
}
