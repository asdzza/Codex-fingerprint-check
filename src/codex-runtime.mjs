import path from 'node:path';
import os from 'node:os';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';

function environmentValue(env, name, platform) {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).find((entry) => entry.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

function cleanPath(value, homeDir) {
  let result = String(value).trim();
  if (/^".*"$/.test(result)) result = result.slice(1, -1);
  if (/^~(?:[\\/]|$)/.test(result)) result = path.join(homeDir, result.slice(1));
  return result;
}

async function readableFile(file) {
  try {
    await access(file, constants.R_OK);
    return (await stat(file)).isFile();
  } catch { return false; }
}

async function runtimeForFile(file, platform, nodePath) {
  if (!await readableFile(file)) return null;
  const resolved = await realpath(file);
  const extension = path.extname(resolved).toLowerCase();
  if (['.cmd', '.bat', '.ps1'].includes(extension)) {
    // npm's global shims and local node_modules/.bin shims both point to
    // @openai/codex/bin/codex.js. Execute that entry point with Node directly
    // so Windows command parsing cannot reinterpret prompt arguments.
    const directory = path.dirname(resolved);
    const entries = [
      path.join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
      path.join(directory, '..', '@openai', 'codex', 'bin', 'codex.js'),
    ];
    for (const entry of entries) {
      if (await readableFile(entry)) {
        return { path: resolved, command: nodePath, args: [await realpath(entry)] };
      }
    }
    throw new Error(`Found Codex shim at ${resolved}, but its @openai/codex/bin/codex.js entry point is missing. Reinstall @openai/codex or set CODEX_FP_CODEX_PATH to the native Codex executable.`);
  }
  if (['.js', '.mjs', '.cjs'].includes(extension)) {
    return { path: resolved, command: nodePath, args: [resolved] };
  }
  if (platform !== 'win32') {
    try { await access(resolved, constants.X_OK); }
    catch { throw new Error(`Codex exists at ${resolved}, but it is not executable. Set executable permissions or choose another Codex executable.`); }
  }
  return { path: resolved, command: resolved, args: [] };
}

/**
 * Resolve Codex without invoking a shell or reading Codex configuration/auth.
 * The optional third argument supplies host details for self-contained tests.
 */
export async function resolveCodexRuntime(explicitPath = null, env = process.env, {
  platform = process.platform,
  homeDir = environmentValue(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) || os.homedir(),
  nodePath = process.execPath,
} = {}) {
  const selected = explicitPath
    || environmentValue(env, 'CODEX_FP_CODEX_PATH', platform)
    || environmentValue(env, 'CODEX_PATH', platform);
  const pathValue = environmentValue(env, 'PATH', platform) || '';
  const searchDirectories = pathValue.split(platform === 'win32' ? ';' : ':')
    .map((entry) => cleanPath(entry, homeDir)).filter(Boolean);

  const candidatesForName = (directory, name) => {
    if (platform !== 'win32' || path.extname(name)) return [path.resolve(directory, name)];
    return ['.exe', '.cmd', '.bat', ''].map((extension) => path.resolve(directory, name + extension));
  };

  const inspect = async (candidates, strict) => {
    let firstError;
    for (const candidate of new Set(candidates)) {
      try {
        const runtime = await runtimeForFile(candidate, platform, nodePath);
        if (runtime) return runtime;
      } catch (err) {
        if (strict) throw err;
        firstError ||= err;
      }
    }
    return firstError || null;
  };

  if (selected) {
    const name = cleanPath(selected, homeDir);
    const directPath = path.isAbsolute(name) || /[\\/]/.test(name);
    const candidates = directPath
      ? [path.resolve(name), ...candidatesForName(path.dirname(path.resolve(name)), path.basename(name))]
      : searchDirectories.flatMap((directory) => candidatesForName(directory, name));
    const runtime = await inspect(candidates, true);
    if (runtime) return runtime;
    throw new Error(`Configured Codex executable was not found or is unreadable: ${selected}. Check codexPath, CODEX_FP_CODEX_PATH, or CODEX_PATH.`);
  }

  const fallbackDirectories = [];
  const add = (...parts) => { if (parts.every(Boolean)) fallbackDirectories.push(path.join(...parts)); };
  const value = (name) => environmentValue(env, name, platform);
  add(path.dirname(nodePath));
  if (platform === 'win32') {
    add(value('APPDATA'), 'npm');
    add(value('LOCALAPPDATA'), 'Microsoft', 'WinGet', 'Links');
    add(value('LOCALAPPDATA'), 'Programs', 'Codex', 'resources');
    add(homeDir, 'scoop', 'shims');
    add(homeDir, '.volta', 'bin');
    add(value('ProgramFiles'), 'nodejs');
  } else {
    add(value('NVM_BIN'));
    add(value('FNM_MULTISHELL_PATH'), 'bin');
    add(value('npm_config_prefix') || value('NPM_CONFIG_PREFIX'), 'bin');
    add(value('VOLTA_HOME'), 'bin');
    add(value('BUN_INSTALL'), 'bin');
    add(homeDir, '.local', 'bin');
    add(homeDir, '.npm-global', 'bin');
    add(homeDir, '.npm', 'bin');
    add(homeDir, '.volta', 'bin');
    add(homeDir, '.bun', 'bin');
    add(homeDir, '.nvm', 'current', 'bin');
    add(homeDir, '.asdf', 'shims');
    add(homeDir, '.local', 'share', 'mise', 'shims');
    fallbackDirectories.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  }
  const candidates = [...searchDirectories, ...fallbackDirectories]
    .flatMap((directory) => candidatesForName(directory, 'codex'));
  if (platform === 'darwin') candidates.push('/Applications/Codex.app/Contents/Resources/codex');
  const result = await inspect(candidates, false);
  if (result && !(result instanceof Error)) return result;
  if (result instanceof Error) throw result;
  throw new Error('Codex CLI was not found. Install @openai/codex, add Codex to PATH, or set CODEX_FP_CODEX_PATH to its absolute path.');
}
