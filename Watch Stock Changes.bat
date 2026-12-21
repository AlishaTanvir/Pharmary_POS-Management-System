@echo off
title Pharmacy POS - live stock changes (database)
cd /d "%~dp0"
npx tsx scripts/watch-stock.ts
pause
