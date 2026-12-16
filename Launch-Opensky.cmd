@echo off
rem Launch Opensky from source (portable Node 22 - system node is not in PATH on this PC)
set "PATH=C:\Users\tfysa\Tools\node-v22.23.4-win-x64;%PATH%"
cd /d C:\Users\tfysa\Tools\opensky
node scripts\start.js
