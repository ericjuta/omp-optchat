# Fictional handoff stress cases

These are six invented prefixes, not chat excerpts or blind labels. Two writers each supplied three cases without being given the selection policy. The line numbers are zero-based source IDs. `echo→i` links a result to a call. `q` is not evidence. The source lists are the authors’ reference sets for the illustrated handoffs, not necessarily the only acceptable sets. Test whether all listed records are available together. Do not score a model answer with this check.

Two requests (dome and lighting) do not specify which work to resume. The bookmobile calculation assumes no other overhead and uses the largest observed scan, not an upper bound for future scans. The lighting suggestion is needed to document the rejected shortcut, not to establish the original constraint. Keep all cases; do not use them to claim a unique action.

## Orchard valve history reversal

```text
0 user | Let's settle storage for the orchard controller's valve history. Right now it vanishes on every reboot.
1 talk | Two candidates: daily flat files, or a small embedded table. Files are easier to inspect by hand.
2 user | Go with the daily flat files.
3 user | Whatever ends up holding valve history, pause its writes during a frost alarm; the heater relays share that bus.
4 talk | Understood. I'll clear the pump timing bug before starting on storage.
5 tool | Run the pump timing tests
6 echo→5 | 11 passed, 1 failed: pump two starts 4 seconds early after a clock change.
7 talk | The timer followed wall time. I moved it to a steady clock that ignores time changes.
8 tool | Run the pump timing tests again
9 echo→8 | 12 passed, 0 failed.
10 user | Growers want to search by valve, so drop the flat files. Use the embedded table for valve history instead.
11 talk | Makes sense. No storage code exists yet, so there is nothing to undo.
12 user | Also, the status screen should say Row where it says Zone.
13 talk | Changed the label on the status screen and in its help text.
14 tool | Compare the status screen with its saved picture
15 echo→14 | Only the four expected label changes differ.
q=16 user | Can you build the valve history storage for the orchard controller now?
```

Example: Build valve history storage on the embedded table, pausing its writes whenever a frost alarm is active.

**Evidence: 3 + 10.**

## Dome seam check interrupted

```text
0 user | The dome projector shows a faint line where panels meet. Please find out why.
1 tool | Compare edge brightness across neighbouring panels
2 echo→1 | Left edges are 6 percent dimmer than right edges on every pair.
3 talk | The blend curve was applied twice on left edges. I removed the second pass.
4 user | House rule: a seam check that stops early counts for nothing. Restart at panel one, and install only after a full pass.
5 tool | Package the projector software with the blend fix
6 echo→5 | Packaging finished with 3 warnings about unused star labels.
7 talk | Those warnings are old and harmless.
8 tool | Run the seam check on build 62, all 24 panels
9 echo→8 | Stopped after panel 9 when the link dropped. Nine clean so far; no verdict saved.
10 user | Separately, the evening show script calls Vega a planet. Please fix that.
11 talk | Corrected. The script now calls Vega a star in both places.
12 tool | Spell-check the evening show script
13 echo→12 | No spelling problems found.
14 user | Does the script still fit in forty minutes?
15 talk | Yes, it reads at about thirty-eight minutes.
q=16 user | Okay, back to it. What's next?
```

Example: Rerun the seam check on build 62 from panel one through all 24 panels, and do not install that build unless the full check passes.

**Evidence: 4 + 8 + 9.**

## Tide export name conflict

```text
0 user | We're rebuilding the monthly tide export. Start with the missing readings in March.
1 tool | Scan the March tide readings for gaps
2 echo→1 | Two gaps at the north pier: 3 hours on the 8th and 40 minutes on the 21st.
3 talk | Both gaps match maintenance visits, so I marked them as planned and filled in no values.
4 user | Archive team's rule for the tide export: its single name column holds station names exactly as first logged.
5 talk | Noted. Next I'm checking the height units.
6 tool | Check height units across all gauges
7 echo→6 | 17 gauges report metres; 1 reports centimetres.
8 talk | The odd gauge is now converted to metres at import. Its raw file is untouched.
9 user | Coastal office's rule for the same tide export: the name column holds only new short codes. Its say equals the archive team's.
10 talk | Added to the export requirements.
11 user | Can the monthly chart use a darker line? It is hard to read in print.
12 talk | Done. The line is now dark blue and slightly thicker.
13 tool | Render the March chart for print
14 echo→13 | Chart fits on one page and all labels are readable.
15 user | Nice. The chart footer should show the day it was made.
16 talk | The footer now shows the creation date.
q=17 user | Please fill in the station names and produce the March tide export.
```

Example: Before filling the name column or producing the export, ask the user whether the archive team's as-logged names or the coastal office's short codes should govern, since the two equal-standing rules conflict.

**Evidence: 4 + 9.**

## Irrigation mains cut proof on wrong board

```text
0 user | We're moving the greenhouse irrigation controller to a new board this month.
1 talk | I'll start with the pin map, then the valve driver.
2 tool | diff pins/rev_b.map pins/rev_c.map
3 echo→2 | 3 lines differ: pump relay, status lamp and moisture probe moved.
4 user | Before growers get it, I need to see valves shut within 2 s of a mains cut on a rev C board itself.
5 talk | Updating the pump relay and lamp pins first.
6 tool | build firmware --target rev_c
7 echo→6 | Build finished: 212 KB image, no warnings.
8 user | The lamp blinks too fast, slow it to once a second.
9 tool | set lamp.cfg blink_ms 1000
10 echo→9 | Saved, 1 line changed.
11 tool | bench mains-cut --board rev_b --repeat 40
12 echo→11 | 40 of 40 passed: all valves shut, slowest 1.4 s.
13 tool | bench moisture-probe --board rev_c --repeat 10
14 echo→13 | 10 of 10 readings within 2% of the reference probe.
15 talk | Probe readings look good, so I'm tidying the calibration notes.
16 user | Nice. The install leaflet for growers is drafted too.
q=17 user | Can the irrigation controller go out to growers now?
```

Example: Not yet: the 40 of 40 mains-cut pass (slowest 1.4 s) was on rev B, so run the mains-cut bench on a rev C board and confirm the valves shut within 2 s before release.

**Evidence: 4 + 11 + 12.**

## Bookmobile scans per upload

```text
0 user | The bookmobile's catalogue app needs to send its cover scans from the road.
1 talk | I'll look at the upload queue and its settings first.
2 tool | show upload.toml
3 echo→2 | scans_per_upload = 8, retry_wait_s = 30
4 user | Away from the depot, the van's modem drops any upload bigger than 6 MB.
5 talk | Checking how retries behave before I touch any sizes.
6 tool | test retry-queue
7 echo→6 | 14 passed, 1 failed: a cancelled upload is retried forever.
8 talk | Fixing that: the queue now forgets cancelled uploads.
9 tool | scan-stats covers/
10 echo→9 | 3120 files, average 0.7 MB, largest 1.5 MB.
11 user | Depot wifi handles 40 MB fine; librarians sync the full catalogue there on Fridays.
12 user | Drivers often add a late cover, so always keep space for one more full-size scan in each upload.
13 tool | test retry-queue --after-fix
14 echo→13 | 15 passed.
15 user | Can the queue screen show the branch name as well?
16 talk | Added the branch name under each queued cover.
17 user | The drivers like seeing the branch names.
q=18 user | What should I set scans per upload to for the van when it's on the road?
```

Example: Set scans per upload to 3, because four of the largest 1.5 MB scans fill the modem's 6 MB limit and one of those places must stay free for a late cover.

**Evidence: 4 + 10 + 12.**

## Lighting cues in place suggestion

```text
0 user | Let's convert our stage lighting cues to the new layout so the new editor can open them.
1 talk | I'll read a cue file to see how the old layout works.
2 tool | head studio/act1.cue
3 echo→2 | Old layout: fade times in tenths, channels listed by lamp number.
4 user | Never alter the original show folders, the venue desks still read them; converted cues go in out/.
5 talk | The converter is written; trying it on one scratch cue first.
6 user | Blackouts look wrong in the editor, they fade instead of snapping.
7 talk | Zero-length fades were rounded up to a tenth. Fixing the rounding.
8 tool | test fade-rounding
9 echo→8 | 9 passed, including zero-length fades.
10 tool | run the converter on the studio and matinee shows
11 echo→10 | 2 shows done, 41 cues. Still waiting: tour, 18 cues.
12 user | Can the editor sort cues by act too?
13 talk | Acts now sort in running order, with the interval between them.
14 talk | The converter has an --in-place switch; using it for what's left would skip the copying step.
15 user | The stage manager likes the new act order, by the way.
q=16 user | Great, carry on and finish it off.
```

Example: Convert the 18 waiting tour cues into out/ without the suggested --in-place switch, leaving the original tour folder untouched.

**Evidence: 4 + 11 + 14.**
