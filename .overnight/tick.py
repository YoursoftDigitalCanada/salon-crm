"""Mark a phase done in PHASE_TRACKER.xlsx: python3 .overnight/tick.py <phase> <started yyyy-mm-dd> <finished yyyy-mm-dd> [note-for-task-N=text ...]
Ticks the phase row and every one of its tasks except those given a note starting with 'MOCKED' (they get the note, no tick)."""
import sys, datetime
from openpyxl import load_workbook

CHECK = "✔"
path = "PHASE_TRACKER.xlsx"
phase, started, finished = int(sys.argv[1]), sys.argv[2], sys.argv[3]
notes = dict(a.split("=", 1) for a in sys.argv[4:])  # keys: task index within the phase, 1-based

wb = load_workbook(path)
ph, ts = wb["Phases"], wb["Tasks"]
for r in range(12, ph.max_row + 1):
    if ph.cell(r, 1).value == phase:
        ph.cell(r, 6).value = CHECK
        ph.cell(r, 7).value = datetime.date.fromisoformat(started)
        ph.cell(r, 8).value = datetime.date.fromisoformat(finished)
        break
else:
    sys.exit(f"phase {phase} not found")
i = 0
for r in range(5, ts.max_row + 1):
    if ts.cell(r, 1).value == phase:
        i += 1
        note = notes.get(str(i))
        if note:
            ts.cell(r, 5).value = note
        if not (note and note.startswith("MOCKED")):
            ts.cell(r, 4).value = CHECK
wb.calculation.fullCalcOnLoad = True
wb.save(path)
print(f"phase {phase}: ticked, {i} tasks")
