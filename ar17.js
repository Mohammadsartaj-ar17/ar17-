#!/usr/bin/env node
// Command line entry point. This file parses arguments and prints results.
// Every action it performs is delegated to src/cli/onboarding.js, which in turn
// calls the existing AR17 components. There is no planning, execution or
// evidence logic here, and this file never spawns a process itself.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  initProject,
  loadBlueprint,
  planProject,
  projectStatus,
  formatStatus,
  runProject,
} from '../src/cli/onboarding.js';

// The options AR17 documents are the keys the rest of this file reads. The
// documented spelling of an option and the key it is read under must be the
// same string, so this table is the single place a canonical key is declared.
// The old camelCase spelling of --test-arg is accepted as an alias, which keeps
// an existing invocation working and costs nothing at the boundary.
const FLAG_ALIASES = new Map([['testArg', 'test-arg']]);

// Options that may be repeated. Each occurrence appends its value, in order.
const REPEATABLE_FLAGS = new Set(['test-arg']);

function flagKey(name) {
  return FLAG_ALIASES.get(name) || name;
}

function fail(message) {
  throw new Error(message);
}

function usage() {
  console.log('usage: ar17 <command> [options]');
  console.log('');
  console.log('  init <dir> <name>          create the AR17 envelope and a starter specification');
  console.log('  spec <dir>                 load the project specification through the Blueprint Loader');
  console.log('  plan <dir>                 build the master plan and work packages');
  console.log('  run <dir>                  execute ready work packages through the real worker');
  console.log('  status <dir>               show durable project and work package status');
  console.log('');
  console.log('common options:');
  console.log('  --spec <file>              specification file, relative to <dir> (default project.spec.md)');
  console.log('  --json                     print the raw result object instead of a summary');
  console.log('');
  console.log('run options:');
  console.log('  --max <n>                  stop after n work packages');
  console.log('  --only <id,id>             run only these work package ids');
  console.log('  --test-command <cmd>       test command, used instead of the project test script');
  console.log('  --test-arg <arg>           argument for --test-command (repeatable)');
  console.log('  --test-arg=<arg>           the same, for an argument that begins with --');
  console.log('  --opencode-command <cmd>   explicit opencode executable');
  console.log('  --model <name>             model passed to the opencode worker');
  console.log('  --timeout <ms>             per work package timeout');
  console.log('  --no-recover               do not attempt recovery after a failing test');
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-recover') {
      flags.recover = false;
      continue;
    }
    if (arg.startsWith('--')) {
      const raw = arg.slice(2);
      const eq = raw.indexOf('=');
      const rawName = eq === -1 ? raw : raw.slice(0, eq);
      const name = flagKey(rawName);
      // The repeatable option also accepts its value attached to the option
      // itself, as --test-arg=--test. That is the only way an argument may begin
      // with "--", and it needs no guessing about what the next token is: the
      // value is simply everything after the first "=". Every other option keeps
      // exactly the spelling it had before.
      const attached = REPEATABLE_FLAGS.has(name) && eq !== -1 ? raw.slice(eq + 1) : null;
      const value = attached === null ? argv[i + 1] : attached;
      if (value === undefined || (attached === null && value.startsWith('--'))) {
        if (REPEATABLE_FLAGS.has(name)) {
          fail(`--${name} requires a value (an argument may not begin with "--"; write it as --${name}=<arg>)`);
        }
        flags[eq === -1 ? name : raw] = true;
        continue;
      }
      if (attached === null) i += 1;
      const key = eq !== -1 && !REPEATABLE_FLAGS.has(name) ? raw : name;
      if (REPEATABLE_FLAGS.has(key)) {
        if (typeof value !== 'string' || !value.trim()) fail(`--${name} requires a non-empty value`);
        flags[key] = flags[key] || [];
        flags[key].push(value);
      } else {
        flags[key] = value;
      }
      continue;
    }
    positional.push(arg);
  }
  return { positional, flags };
}

function asNumber(value, fallback) {
  if (value === undefined || value === true) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`expected a number but got "${value}"`);
  return n;
}

// The test command AR17 will run, read from the documented option spellings.
//
// A test argument is only meaningful together with --test-command, so one
// without the other is reported instead of quietly dropped: falling back to the
// project's own test script, or to the bare configured command, would run
// something the caller never asked for and still record it as a result.
function testCommandFrom(flags) {
  const command = flags['test-command'];
  const args = flags['test-arg'];

  if (command === undefined) {
    if (args !== undefined) fail('--test-arg requires --test-command <cmd>');
    return null;
  }
  if (typeof command !== 'string' || !command.trim()) {
    fail(`--test-command requires a value, got ${JSON.stringify(command)}`);
  }
  return {
    command,
    args: Array.isArray(args) ? args.slice() : args === undefined ? [] : [args],
  };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  const dir = positional[1];

  switch (cmd) {
    case 'init': {
      const result = initProject(dir, { name: positional[2], spec: flags.spec || undefined });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
        break;
      }
      console.log(`initialized AR17 project "${result.name}" at ${result.root}`);
      if (result.specWritten) console.log(`starter specification: ${result.specPath}`);
      console.log(`next: edit ${result.specPath}, then run "ar17 plan ${dir}"`);
      break;
    }

    case 'spec': {
      const result = loadBlueprint(dir, { spec: flags.spec || undefined });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
        break;
      }
      console.log(`loaded ${result.specPath}`);
      console.log(`project: ${result.blueprint.project.name} (${result.blueprint.project.kind})`);
      console.log(`work packages in blueprint: ${result.blueprint.workPackages.length}`);
      console.log(`spec id: ${result.blueprint.specId}   content hash: ${result.blueprint.contentHash.slice(0, 12)}`);
      break;
    }

    case 'plan': {
      const result = planProject(dir, { spec: flags.spec || undefined });
      if (flags.json) {
        console.log(JSON.stringify({ ...result, plan: undefined }, null, 2));
        break;
      }
      console.log(`planned "${result.projectName}" from the project specification`);
      for (const w of result.workPackages) {
        const deps = w.deps.length ? ` (deps: ${w.deps.join(', ')})` : '';
        console.log(`  ${w.id}  ${w.state}  ${w.title}${deps}`);
      }
      console.log(`next: run "ar17 run ${dir}"`);
      break;
    }

    case 'run': {
      const result = await runProject(dir, {
        spec: flags.spec || undefined,
        maxWorkPackages: asNumber(flags.max, Infinity),
        only: flags.only ? String(flags.only).split(',').map((s) => s.trim()).filter(Boolean) : null,
        testCommand: testCommandFrom(flags),
        opencodeCommand: typeof flags['opencode-command'] === 'string' ? flags['opencode-command'] : null,
        model: typeof flags.model === 'string' ? flags.model : null,
        timeoutMs: asNumber(flags.timeout, 600000),
        recover: flags.recover !== false,
        log: (line) => console.log(line),
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
        break;
      }
      console.log('');
      for (const p of result.packages) {
        const bits = [p.result || p.finalState || 'unknown'];
        if (p.test) bits.push(`test=${p.test.status}`);
        if (p.verification) bits.push(`verification=${p.verification.state}`);
        console.log(`  ${p.id}  ${bits.join('  ')}`);
      }
      if (result.blocked && result.blocked.length) console.log(`  blocked on dependencies: ${result.blocked.join(', ')}`);
      if (result.integration) console.log(`integration: ${result.integration.status}${result.integration.reason ? ` (${result.integration.reason})` : ''}`);
      if (result.acceptance) console.log(`acceptance: ${result.acceptance.outcome}${result.acceptance.reason ? ` (${result.acceptance.reason})` : ''}`);
      if (result.stopped) console.log(result.stopped);
      break;
    }

    case 'status': {
      const result = projectStatus(dir || '.');
      console.log(flags.json ? JSON.stringify(result, null, 2) : formatStatus(result));
      break;
    }

    default:
      usage();
      process.exitCode = 2;
  }
}

// Exported so the documented CLI contract can be exercised directly, without a
// project or a worker. Nothing here runs at import time; `main` still runs
// exactly as before when this file is the process entry point.
export { parseArgs, testCommandFrom };

function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((err) => {
    console.error(`ar17: ${err.message}`);
    process.exitCode = 1;
  });
}
