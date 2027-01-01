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

const MAX_PLANTUML_SVG_BYTES = 5 * 1024 * 1024;

export class PlantUmlRenderer {
  private cache = new Map<string, string>();
  private availabilityCache: boolean | null = null;

  constructor(private configGetter: () => PlantUmlConfig = () => ({})) {}

  /**
   * Resets internal caches (useful for testing or config updates).
   */
  public resetCache(): void {
    this.cache.clear();
    this.availabilityCache = null;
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

    const execInfo = this.resolveExecution();

    // Test run with -version
    return new Promise<boolean>((resolve) => {
      try {
        const testArgs = execInfo.command === 'java'
          ? [execInfo.args[0], execInfo.args[1], execInfo.args[2], '-version']
          : ['-version'];

        const proc = child_process.spawn(execInfo.command, testArgs, {
          stdio: ['ignore', 'ignore', 'ignore'],
          timeout: 2000,
        });

        proc.on('error', () => {
          this.availabilityCache = false;
          resolve(false);
        });

        proc.on('close', (code) => {
          const available = code === 0;
          this.availabilityCache = available;
          resolve(available);
        });
      } catch {
        this.availabilityCache = false;
        resolve(false);
      }
    });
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

    const timeoutMs = options?.timeoutMs ?? 5000;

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
          finish('reject', new Error(`PlantUML SVG output exceeded ${MAX_PLANTUML_SVG_BYTES} bytes`));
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
          const finalSvg = svgStart >= 0 && svgEnd >= 0
            ? stdout.substring(svgStart, svgEnd + 6)
            : stdout;

          if (this.cache.size >= MAX_CACHE_ENTRIES) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) {
              this.cache.delete(oldestKey);
            }
          }
          this.cache.set(hash, finalSvg);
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
    (defaultInstance as unknown as { configGetter: () => PlantUmlConfig }).configGetter = configGetter;
    defaultInstance.resetCache();
  }
  return defaultInstance;
}

export function resetDefaultPlantUmlRendererCache(): void {
  defaultInstance?.resetCache();
}
