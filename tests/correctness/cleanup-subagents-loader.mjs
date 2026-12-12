// Load src/utils/cleanup.ts with real fs, but stub the heavy/unrelated modules
// that cleanupOldSessionFiles never exercises. Mirrors project-experience-loader.
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

export async function load(url, context, nextLoad) {
  if (url.endsWith('/src/utils/cleanup.ts')) {
    return {
      format: 'module',
      source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' }),
      shortCircuit: true,
    };
  }
  return nextLoad(url, context);
}

const data = source => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL ?? '';
  if (!/\/src\/utils\/(cleanup)\.ts$/.test(parent)) return nextResolve(specifier, context);

  const stubs = {
    'bun:bundle': 'export const feature=()=>false;',
    // Real fsOperations.ts uses the `using` keyword (explicit resource mgmt),
    // which strip-types cannot compile. Provide an equivalent node:fs shim.
    './fsOperations.js': `import fs from "node:fs";
      const impl = {
        readdir: (p) => fs.promises.readdir(p, { withFileTypes: true }),
        stat: (p) => fs.promises.stat(p),
        unlink: (p) => fs.promises.unlink(p),
        rmdir: (p) => fs.promises.rmdir(p),
        rm: (p, o) => fs.promises.rm(p, o),
        readFile: (p, e) => fs.promises.readFile(p, e),
        writeFile: (p, d) => fs.promises.writeFile(p, d),
      };
      export const getFsImplementation = () => impl;
      export const setFsImplementation = () => {};`,
    './envUtils.js': 'import {join} from "node:path"; export const getFutureConfigHomeDir=()=>process.env.FUTURE_CONFIG_DIR;',
    '../services/analytics/index.js': 'export const logEvent=()=>{};',
    // baseCache honors FC_CACHE_ROOT so a production-acceptance run can sweep
    // the live cache root; normal tests leave it unset and use the tmpdir.
    './cachePaths.js': 'export const CACHE_PATHS={baseCache:()=>process.env.FC_CACHE_ROOT||process.env.FUTURE_CONFIG_DIR+"/cache",errors:()=>process.env.FUTURE_CONFIG_DIR+"/errors",baseLogs:()=>process.env.FUTURE_CONFIG_DIR+"/logs",messages:()=>process.env.FUTURE_CONFIG_DIR+"/messages",mcpLogs:(n)=>process.env.FUTURE_CONFIG_DIR+"/cache/x/mcp-logs-"+n};',
    './debug.js': 'export const logForDebugging=()=>{};',
    './imageStore.js': 'export const cleanupOldImageCaches=async()=>({messages:0,errors:0});',
    './lockfile.js': 'export const lock=async()=>{}; export const unlock=async()=>{};',
    './log.js': 'export const logError=()=>{};',
    './nativeInstaller/index.js': 'export const cleanupOldVersions=async()=>{};',
    './pasteStore.js': 'export const cleanupOldPastes=async()=>({messages:0,errors:0});',
    '../utils/sessionStorage.js': 'import {join} from "node:path"; export const getProjectsDir=()=>join(process.env.FUTURE_CONFIG_DIR,"projects");',
    './sessionStorage.js': 'import {join} from "node:path"; export const getProjectsDir=()=>join(process.env.FUTURE_CONFIG_DIR,"projects");',
    './settings/allErrors.js': 'export const getSettingsWithAllErrors=()=>({errors:[]});',
    './settings/settings.js': 'export const getSettings_DEPRECATED=()=>({}); export const rawSettingsContainsKey=()=>false;',
    './toolResultStorage.js': 'export const TOOL_RESULTS_SUBDIR="tool-results";',
    './worktree.js': 'export const cleanupStaleAgentWorktrees=async()=>0;',
  };
  if (stubs[specifier]) return data(stubs[specifier]);

  // Real modules that compile fine: envUtils, fsOperations.
  if (specifier.endsWith('.js')) {
    return { url: new URL(specifier.replace(/\.js$/, '.ts'), parent).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
