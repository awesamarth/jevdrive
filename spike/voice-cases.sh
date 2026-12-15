#!/bin/sh
# Voice engine on varied requests (simulated speech; browser work in an isolated Chrome).
export JEVDRIVE_VOICE_BROWSER=isolated
for s in \
  "open finder and go to the downloads folder" \
  "open system settings and go to the displays page" \
  "go to wikipedia and search for the eiffel tower and then open the history section" \
  "open hacker news and then open the comments of the top story" \
  "open calculator, no wait, open notes instead" \
  "go to example.com and tell me what the page says" \
  ; do
  echo "=================== $s"
  bun src/cli.ts voice --say "$s" 2>&1 | grep -v 'brain call'
done
