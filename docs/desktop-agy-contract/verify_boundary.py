"""Offline Desktop boundary regressions and optional readback of a saved standard run."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

here=Path(__file__).resolve().parent
root=here.parents[1]
pipe=root/"apps/pipe"
agy=pipe/"src/drivers/agy"
# Deliberate allow-list. No provider launchers, display drivers or network fixtures.
cases=[
    "agy-desktop-gateway.policy","agy-direct-child.adapter.integration",
    "agy-direct-desktop-click.integration","agy-direct-hooks.service.integration",
    "agy-direct-io.adapter.integration","agy-direct-lookup.integration","agy-direct-model.policy",
    "agy-direct-ownership.integration","agy-direct-peer-next.integration",
    "agy-direct-approval.integration","agy-direct-questions.integration",
    "agy-direct-prompt-review.integration","agy-direct-refresh.integration","agy-terminal-pickup.integration",
    "agy-direct-picker-window.integration","agy-direct-standard-entry.integration",
    "agy-direct-stop-click.integration","agy-direct-terminal-task.integration",
    "agy-direct-withdraw.integration","agy-picker.policy","agy-terminal-end.policy",
    "agy-terminal-input.integration","agy-steer-transfer.service.integration",
]
tests=[agy/(name+".test.ts") for name in cases]+[
    pipe/"src/translators/desktop-operations.policy.integration.test.ts",
    pipe/"src/adapters/sqlite/exchange.sqlite.integration.test.ts",
]
def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--saved",type=Path,help="Completed private picker evidence. No live launch.")
    parser.add_argument("--affected",nargs="+",choices=[p.name for p in tests])
    parser.add_argument("--only",nargs="+",choices=["cases","types","readback"])
    args=parser.parse_args()
    selected=[p for p in tests if not args.affected or p.name in args.affected]
    steps={
        "cases":["bun","test",*[str(p.relative_to(root)) for p in selected]],
        "types":["bun","--bun","x","--no-install","tsc","--project","apps/pipe/tsconfig.json","--incremental","false","--noEmit","--pretty","false"],
    }
    if args.saved:
        steps["readback"]=[sys.executable,"-B",here/"batch_views.py",args.saved.resolve()]
    if args.only and "readback" in args.only and not args.saved:
        parser.error("readback requires --saved")
    results={}
    for name,cmd in steps.items():
        if args.only and name not in args.only:continue
        results[name]=subprocess.run(cmd,cwd=root,check=False).returncode
        if name=="readback" and not results[name]:
            data=json.loads((here/"behavior.json").read_bytes())
            trials=[r for r in data["cases"] if r["stage"]=="standard-scope" and r["name"]=="Picker with two active workers"]
            if len(trials)!=1 or not trials[0].get("facts",{}).get("gesture_unconfirmed"):
                results[name]=1
            elif not any(r.get("facts",{}).get("model_requests")==0 for r in trials[0]["earlier"]):
                results[name]=1
            for r in data["cases"]:
                if r["name"]=="Workspace pre-input SDK registration" and r["source_digest"]=="1b30d6147dbd4e62b068301ae3dd577fa1595742297fbe95032961ba76358a49":
                    results[name]=1
    print("Offline boundary",results)
    return int(any(results.values()))
if __name__=="__main__":sys.exit(main())
