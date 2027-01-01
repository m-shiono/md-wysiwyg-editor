import * as child_process from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { StringDecoder } from 'string_decoder';

interface PlantUmlConfig {
  jarPath?: string;
  command?: string;
}

interface PlantUmlExecutionOptions {
  timeoutMs?: number;
  config?: PlantUmlConfig;
}

const MAX_CACHE_ENTRIES = 100;
const MAX_CACHE_BYTES = 20 * 1024 * 1024;
const MAX_PLANTUML_SVG_BYTES = 5 * 1024 * 1024;

export class PlantUmlRenderer {
  private cache = new Map<string, string>();
  private cacheBytes = 0;
  private availabilityCache: boolean | null = null;
  private availabilityInFlight: Promise<boolean> | null = null;
  private renderInFlight = new Map<string, Promise<string>>();
  private cacheGeneration = 0;

  constructor(private configGetter: () => PlantUmlConfig = () => ({})) {}

  /**
   * Resets internal caches (useful for testing or config updates).
   */
  public resetCache(): void {
    this.cacheGeneration += 1;
    this.cache.clear();
    this.cacheBytes = 0;
    this.availabilityCache = null;
    this.availabilityInFlight = null;
    this.renderInFlight.clear();
  }

  /**
   * Resolves the executable and arguments for PlantUML.
   * Order of precedence:
   * 1. Explicit jarPath in config (if file exists)
   * 2. PLANTUML_JAR environment variable (if file exists)
   * 3. Explicit command in config
   * 4. System 'plantuml' command
   */
  public resolveExecution(overrideConfig?: PlantUmlConfig): { command: string; args: string[] } {
    const config = overrideConfig ?? this.configGetter();

    // 1. Explicit jarPath
    if (config.jarPath && config.jarPath.trim() !== '') {
      const jar = config.jarPath.trim();
      if (fs.existsSync(jar)) {
        return {
          command: 'java',
          args: ['-DPLANTUML_SECURITY_PROFILE=SANDBOX', '-jar', jar, '-tsvg', '-pipe'],
        };
      }
    }

    // 2. PLANTUML_JAR environment variable
    const envJar = process.env.PLANTUML_JAR;
    if (envJar && envJar.trim() !== '') {
      if (fs.existsSync(envJar.trim())) {
        return {
          command: 'java',
          args: ['-DPLANTUML_SECURITY_PROFILE=SANDBOX', '-jar', envJar.trim(), '-tsvg', '-pipe'],
        };
      }
    }

    // 3. Explicit command
    if (config.command && config.command.trim() !== '') {
      const cmd = config.command.trim();
      return { command: cmd, args: ['-tsvg', '-pipe'] };
    }

    // 4. Default 'plantuml' command on PATH
    return { command: 'plantuml', args: ['-tsvg', '-pipe'] };
  }

  /**
   * Checks if PlantUML execution environment is available.
   * If not available, returns false silently without throwing errors.
   */
  public async isAvailable(): Promise<boolean> {
    if (this.availabilityCache !== null) {
      return this.availabilityCache;
    }
    if (this.availabilityInFlight) {
      return this.availabilityInFlight;
    }

    const gen = this.cacheGeneration;
    const execInfo = this.resolveExecution();

    // Test run with -version (coalesced across concurrent callers)
    const probe = new Promise<boolean>((resolve) => {
      try {
        const testArgs =
          execInfo.command === 'java'
            ? [execInfo.args[0], execInfo.args[1], execInfo.args[2], '-version']
            : ['-version'];

        const proc = child_process.spawn(execInfo.command, testArgs, {
          stdio: ['ignore', 'ignore', 'ignore'],
          timeout: 2000,
        });

        proc.on('error', () => {
          if (this.cacheGeneration === gen) {
            this.availabilityCache = false;
          }
          resolve(false);
        });

        proc.on('close', (code) => {
          const available = code === 0;
          if (this.cacheGeneration === gen) {
            this.availabilityCache = available;
          }
          resolve(available);
        });
      } catch {
        if (this.cacheGeneration === gen) {
          this.availabilityCache = false;
        }
        resolve(false);
      }
    }).finally(() => {
      if (this.cacheGeneration === gen) {
        this.availabilityInFlight = null;
      }
    });
    this.availabilityInFlight = probe;
    return probe;
  }

  /**
   * Renders PlantUML source code into SVG.
   * Returns empty string if unavailable or on error.
   */
  public async renderSvg(source: string, options?: PlantUmlExecutionOptions): Promise<string> {
    if (!source || source.trim() === '') {
      return '';
    }

    // Normalize source: if it already begins with @start... (case-insensitive), do not wrap in @startuml
    let normalizedSource = source.trim();
    if (!/^@start[a-z]+/i.test(normalizedSource)) {
      normalizedSource = `@startuml\n${normalizedSource}\n@enduml`;
    }

    const execInfo = this.resolveExecution(options?.config);

    // Always include resolved command/args in cache key so config changes invalidate cached SVGs
    const cacheKeyInput = `${execInfo.command}\0${execInfo.args.join('\0')}\0${normalizedSource}`;
    const hash = crypto.createHash('sha256').update(cacheKeyInput).digest('hex');
    const cached = this.cache.get(hash);
    if (cached) {
      this.cache.delete(hash);
      this.cache.set(hash, cached);
      return cached;
    }
    const existingInFlight = this.renderInFlight.get(hash);
    if (existingInFlight) {
      return existingInFlight;
    }

    const gen = this.cacheGeneration;
    const timeoutMs = options?.timeoutMs ?? 5000;
    const task = this.spawnAndRender(execInfo, normalizedSource, hash, timeoutMs, gen).finally(
      () => {
        if (this.cacheGeneration === gen && this.renderInFlight.get(hash) === task) {
          this.renderInFlight.delete(hash);
        }
      },
    );
    this.renderInFlight.set(hash, task);
    return task;
  }

  private spawnAndRender(
    execInfo: { command: string; args: string[] },
    normalizedSource: string,
    hash: string,
    timeoutMs: number,
    gen: number,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let stdout = '';
      let timedOut = false;
      let settled = false;

      const finish = (result: 'resolve' | 'reject', value?: string | Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (result === 'reject' && value instanceof Error) {
          reject(value);
        } else {
          resolve(typeof value === 'string' ? value : '');
        }
      };

      let proc: child_process.ChildProcess;
      let timer: ReturnType<typeof setTimeout>;
      try {
        proc = child_process.spawn(execInfo.command, execInfo.args, {
          stdio: ['pipe', 'pipe', 'ignore'],
          env: {
            ...process.env,
            PLANTUML_SECURITY_PROFILE: 'SANDBOX',
          },
        });
      } catch {
        return resolve('');
      }

      timer = setTimeout(() => {
        timedOut = true;
        const stdin = proc.stdin;
        if (stdin && !stdin.destroyed) {
          stdin.destroy();
        }
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish('reject', new Error(`PlantUML render timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      let stdoutBytes = 0;
      const stdoutDecoder = new StringDecoder('utf8');
      proc.stdout?.on('data', (chunk: Buffer) => {
        if (settled) {
          return;
        }
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > MAX_PLANTUML_SVG_BYTES) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish(
            'reject',
            new Error(`PlantUML SVG output exceeded ${MAX_PLANTUML_SVG_BYTES} bytes`),
          );
          return;
        }
        stdout += stdoutDecoder.write(chunk);
      });

      proc.on('error', () => {
        if (!timedOut) {
          // Process failed to spawn or execute
          finish('resolve', '');
        }
      });

      proc.on('close', (code) => {
        if (timedOut) {
          return;
        }
        stdout += stdoutDecoder.end();

        if (code === 0 && stdout.includes('<svg')) {
          // Extract SVG part if extra text exists
          const svgStart = stdout.indexOf('<svg');
          const svgEnd = stdout.lastIndexOf('</svg>');
          const finalSvg =
            svgStart >= 0 && svgEnd >= 0 ? stdout.substring(svgStart, svgEnd + 6) : stdout;

          if (this.cacheGeneration === gen) {
            const entryBytes = Buffer.byteLength(finalSvg, 'utf8');
            if (entryBytes <= MAX_CACHE_BYTES) {
              while (
                this.cache.size >= MAX_CACHE_ENTRIES ||
                this.cacheBytes + entryBytes > MAX_CACHE_BYTES
              ) {
                const oldestKey = this.cache.keys().next().value;
                if (oldestKey === undefined) {
                  break;
                }
                const oldestVal = this.cache.get(oldestKey);
                this.cache.delete(oldestKey);
                if (oldestVal !== undefined) {
                  this.cacheBytes = Math.max(
                    0,
                    this.cacheBytes - Buffer.byteLength(oldestVal, 'utf8'),
                  );
                }
              }
              this.cache.set(hash, finalSvg);
              this.cacheBytes += entryBytes;
            }
          }
          finish('resolve', finalSvg);
        } else {
          // Process exited with non-zero or invalid SVG
          finish('resolve', '');
        }
      });

      const stdin = proc.stdin;
      if (!stdin) {
        finish('resolve', '');
        return;
      }
      stdin.on('error', () => {
        /* EPIPE after kill/timeout — ignore */
      });
      try {
        const ok = stdin.write(normalizedSource, 'utf-8');
        if (!ok) {
          stdin.once('drain', () => {
            try {
              stdin.end();
            } catch {
              /* ignore */
            }
          });
        } else {
          stdin.end();
        }
      } catch {
        finish('resolve', '');
      }
    });
  }
}

let defaultInstance: PlantUmlRenderer | null = null;

export function getDefaultPlantUmlRenderer(configGetter?: () => PlantUmlConfig): PlantUmlRenderer {
  if (!defaultInstance) {
    defaultInstance = new PlantUmlRenderer(configGetter);
  } else if (configGetter) {
    (defaultInstance as unknown as { configGetter: () => PlantUmlConfig }).configGetter =
      configGetter;
    defaultInstance.resetCache();
  }
  return defaultInstance;
}

export function resetDefaultPlantUmlRendererCache(): void {
  defaultInstance?.resetCache();
}
