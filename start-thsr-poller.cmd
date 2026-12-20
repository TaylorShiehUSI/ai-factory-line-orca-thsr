@echo off
title THSR LINE Pull Worker
cd /d "%~dp0"
node poller.mjs
pause
