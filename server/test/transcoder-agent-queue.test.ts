import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The agent runs the heavy ffmpeg work for a Foldergram server, and it has a
 * fixed number of slots. The queue is shared with the plugins - the AI
 * analysis plugin sends its audio extractions as `ai-audio` jobs - so the
 * work the gallery itself waits for has to take the free slots first.
 */

interface AgentHandle {
  baseUrl: string;
  stop: () => Promise<void>;
}

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * A fake ffmpeg.
 *
 * It answers the version and encoder probes, and for a real job it writes
 * the output file. A job whose source is named `slow` takes a couple of
 * seconds, so the jobs after it have to wait for a slot.
 */
const FAKE_FFMPEG = `#!/bin/sh
case "$1" in
  -hide_banner)
    echo "ffmpeg version 7.1.5-fake"
    exit 0
    ;;
esac

input=""
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-i" ]; then
    input="$arg"
  fi
  out="$arg"
  prev="$arg"
done

case "$input" in
  *slow*) sleep 2 ;;
esac

printf 'fake-output' > "$out"
exit 0
`;

async function startAgent(): Promise<AgentHandle> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'foldergram-agent-'));
  const ffmpegPath = path.join(tempRoot, 'ffmpeg');
  await fs.writeFile(ffmpegPath, FAKE_FFMPEG, { mode: 0o755 });

  const port = await findFreePort();
  const agentPath = path.join(process.cwd(), '..', 'services', 'transcoder', 'agent.mjs');

  const child = (await import('node:child_process')).spawn(process.execPath, [agentPath], {
    env: {
      ...process.env,
      FOLDERGRAM_TRANSCODER_HOST: '127.0.0.1',
      FOLDERGRAM_TRANSCODER_PORT: String(port),
      FOLDERGRAM_TRANSCODER_ALLOW_ANONYMOUS: '1',
      FOLDERGRAM_TRANSCODER_TOKEN: '',
      FOLDERGRAM_TRANSCODER_CONCURRENCY: '1',
      FOLDERGRAM_TRANSCODER_QUEUE: '8',
      FOLDERGRAM_TRANSCODER_TMP: path.join(tempRoot, 'jobs'),
      FOLDERGRAM_TRANSCODER_FFMPEG: ffmpegPath,
      FOLDERGRAM_TRANSCODER_TIMEOUT_MS: '60000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) {
        return {
          baseUrl,
          stop: async () => {
            child.kill('SIGKILL');
            await fs.rm(tempRoot, { recursive: true, force: true });
          }
        };
      }
    } catch {
      // The agent is not listening yet.
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  child.kill('SIGKILL');
  await fs.rm(tempRoot, { recursive: true, force: true });
  throw new Error('The transcoder agent did not start.');
}

/** Send one job to the agent. The name of the source says which one it is. */
async function runJob(
  agent: AgentHandle,
  options: { label: string; inputName: string; priority?: string },
  completionOrder: string[]
): Promise<number> {
  const plans = Buffer.from(
    JSON.stringify({ plans: [{ encoder: 'software', args: ['-i', '{input}', '{output}'] }] }),
    'utf8'
  ).toString('base64');

  const headers: Record<string, string> = {
    'content-type': 'application/octet-stream',
    'x-foldergram-plans': plans,
    'x-foldergram-label': options.label,
    'x-foldergram-input-name': options.inputName,
    'x-foldergram-output-name': 'out.mp4'
  };

  if (options.priority) {
    headers['x-foldergram-priority'] = options.priority;
  }

  const response = await fetch(`${agent.baseUrl}/v1/transcode`, {
    method: 'POST',
    headers,
    body: Buffer.from('the source file')
  });

  completionOrder.push(options.inputName);

  return response.status;
}

/** Wait until the agent is busy with a job. */
async function waitForRunningJob(agent: AgentHandle): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(`${agent.baseUrl}/health`);
    const health = (await response.json()) as { running: number };

    if (health.running > 0) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error('The agent never started the job.');
}

describe.sequential('transcoder agent queue', () => {
  let agent: AgentHandle;

  beforeAll(async () => {
    agent = await startAgent();
  });

  afterAll(async () => {
    await agent?.stop();
  });

  it('gives the free slots to the high priority jobs first', async () => {
    const completionOrder: string[] = [];

    // The first job takes the only slot and holds it for a couple of seconds.
    const running = runJob(
      agent,
      { label: 'video-preview', inputName: 'slow.mp4', priority: 'high' },
      completionOrder
    );
    await waitForRunningJob(agent);

    // These two wait. The one with the high priority has to go first.
    const high = runJob(
      agent,
      { label: 'video-thumbnail', inputName: 'high.mp4', priority: 'high' },
      completionOrder
    );
    const normal = runJob(
      agent,
      { label: 'ai-audio', inputName: 'normal.mp4', priority: 'normal' },
      completionOrder
    );

    const statuses = await Promise.all([running, high, normal]);

    expect(statuses).toEqual([200, 200, 200]);
    expect(completionOrder).toEqual(['slow.mp4', 'high.mp4', 'normal.mp4']);
  });

  it('orders the gallery labels first even without a priority header', async () => {
    const completionOrder: string[] = [];

    const running = runJob(agent, { label: 'video-preview', inputName: 'slow.mp4' }, completionOrder);
    await waitForRunningJob(agent);

    const background = runJob(agent, { label: 'ai-audio', inputName: 'normal.mp4' }, completionOrder);
    const gallery = runJob(agent, { label: 'video-thumbnail', inputName: 'gallery.mp4' }, completionOrder);

    const statuses = await Promise.all([running, background, gallery]);

    expect(statuses).toEqual([200, 200, 200]);
    expect(completionOrder).toEqual(['slow.mp4', 'gallery.mp4', 'normal.mp4']);
  });

  it('reports how many jobs are waiting at each priority', async () => {
    const response = await fetch(`${agent.baseUrl}/health`);
    const health = (await response.json()) as {
      concurrency: number;
      running: number;
      queued: number;
      queuedByPriority: { high: number; normal: number };
    };

    expect(health.concurrency).toBe(1);
    expect(health.queued).toBe(0);
    expect(health.queuedByPriority.high).toBe(0);
    expect(health.queuedByPriority.normal).toBe(0);
  });
});
