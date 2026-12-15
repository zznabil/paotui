@echo off
setlocal
cd /d "%~dp0.."
set "PAOTUI_OWNED_NATIVE=%CD%\.native-build\turn4-final.node"
if defined PAOTUI_ACCEPTANCE_NATIVE set "PAOTUI_OWNED_NATIVE=%PAOTUI_ACCEPTANCE_NATIVE%"
if not exist "%PAOTUI_OWNED_NATIVE%" (
 echo The reviewed native test build is missing. No input will run.
 exit /b 1
)
set "PAOTUI_NATIVE_FILE=%CD%\test\bench-native.cjs"
set "PAOTUI_BENCH_NATIVE=%PAOTUI_OWNED_NATIVE%"
set "PAOTUI_STOP_ON_REFUSAL=1"
echo Owner-attended Paotui validation. Only disposable test windows receive input.
echo Candidate native: "%PAOTUI_OWNED_NATIVE%"
echo Select the exact queue fixture named in READY, click its Begin button,
echo release all keys and buttons, and leave input untouched.
echo Do not press Escape until the explicit PRESS ESCAPE NOW cue in phase two.
if /i "%~1"=="primitives" goto primitives
echo Phase one: unchanged a3b82d8 native baseline, five runs per task.
set "PAOTUI_BENCH_NATIVE=%CD%\.native-build\claude-turn3-stamped.node"
set "PAOTUI_AX_QUERY_BULK=0"
node test/bench-speed.mjs --flow fast --owner-ready true --reps 5 --out test/speed-results/codex-turn4-owned-baseline.json
if errorlevel 1 goto stopped
echo Phase two: candidate, five runs per task. Select the new queue fixture.
set "PAOTUI_BENCH_NATIVE=%PAOTUI_OWNED_NATIVE%"
set "PAOTUI_AX_QUERY_BULK=1"
node test/bench-speed.mjs --flow fast --owner-ready true --reps 5 --out test/speed-results/codex-turn4-owned-families.json
if errorlevel 1 goto stopped
:primitives
set "PAOTUI_BENCH_NATIVE=%PAOTUI_OWNED_NATIVE%"
set "PAOTUI_AX_QUERY_BULK=1"
echo Phase three creates another uniquely named fixture with a new Begin button.
node test/bench-owned-primitives.mjs --out test/speed-results/codex-turn4-owned-primitives.json
if errorlevel 1 goto stopped
echo Validation completed. Physical Escape has stopped all further input.
exit /b 0
:stopped
echo Validation stopped. No automatic retry or focus workaround will run.
echo Leave the results for the coordinator. Do not relaunch until asked.
exit /b 1
