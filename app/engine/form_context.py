"""Search indexes used by interactive form hints; built once per immutable ledger version."""
from bisect import bisect_left
from collections import defaultdict


class FormReadings:
    def __init__(self, records, points):
        levels = {}
        for p in points:
            after = p.elec[1]
            if after is not None and p.k and after.stock_reference is None:
                levels[p.id] = min(100, round(after.value / p.k))
        self.times = {}
        self.odometer = []
        self.soc = []
        self.kinds = defaultdict(list)
        for r in sorted(records, key=lambda r: (r.ts, r.id)):
            key = (r.ts, r.id)
            self.times[r.id] = r.ts
            self.kinds[r.kind].append((*key, r.id))
            if r.odo is not None and not r.odo_estimated:
                self.odometer.append((*key, r.odo))
            value = levels.get(r.id, r.soc_after if r.kind == "charge" else r.soc_before)
            if value is not None:
                self.soc.append((*key, value))

    @staticmethod
    def near(rows, key, skip, *, forward=False):
        # A two-field key sorts before a three-field row with the same timestamp/ID.
        i = bisect_left(rows, key)
        if not forward:
            i -= 1
        if 0 <= i < len(rows) and rows[i][1] == skip:
            i += 1 if forward else -1
        return rows[i] if 0 <= i < len(rows) else None
