"""Offline verification of released numerical tables. Python 3.12, Linux.

By default this reads only the repository and creates ephemeral working files.
Supply --migration-cache for a full process restart replay on original project
sources with the saved responses and Ruff. Use --long for all 40,320 orders
and the 53,965-step stress suite. See README for collecting external sources.
"""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
PY = [sys.executable, "-B"]


def run(*args, path=HERE):
    return subprocess.check_output([*PY, *map(str,args)], cwd=path)


def compare(filename,*args):
    data = run(*args)
    if data != (HERE / filename).read_bytes():
        raise ValueError("reproduction mismatch for " + filename)
    print("matched", filename, flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--migration-cache',type=Path)
    ap.add_argument('--long',action='store_true')
    args = ap.parse_args()
    if not __debug__:
        raise ValueError("use Python with assertions enabled")
    run('-m','unittest','-v','test_state','live.test_cohorts','live.test_multibatch')
    compare('gitresults.json','gitpaths.py')
    for module,dst in [('live.test_cohorts','cohort_results'),('live.price_study','price_results'),
                       ('live.git_batches','git_batches')]:
        compare('live/'+dst+'.json','-m',module)
    compare('live/traces/summary.json','live/traces/replay_traces.py')
    compare('live/traces/meter.json','live/traces/meter.py')
    compare('live/cold_start.json','live/cold_start.py','live/results')
    compare('live/index_results.json','live/index_control.py')
    run('live/choice/queue_study.py','--out','live/choice/results')
    compare('live/choice/results/controls.json','live/choice/controls.py','--out','live/choice/results')
    metrics = json.loads((HERE/'live/results/summary.json').read_bytes())
    if args.migration_cache is not None:
        cache = ['--cache',args.migration_cache.resolve()]
        for size,extra in [('0.5B',[]),('1.5B',[]),('0.5B',['--examples'])]:
            run('live/run_live.py','--offline','--size',size,'--out','live/results',*cache,*extra)
            print('matched all coordinator restarts',size,*extra,flush=True)
    else:
        cache = []
        # Without the external source, compare all computed fields but
        # do not claim an independent run of the third-party static grader.
        metrics.update(verifier='logged verify_project',distinct_rechecks=0)
    data = run('live/analyze.py','--data','live/results','--with-examples',*cache)
    if json.loads(data) != metrics:
        raise ValueError('mismatched migration statistics')
    print('matched live/results/summary.json',metrics['verifier'],flush=True)
    if args.long:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for path in ['fixture.json','state.py','replay.py']:
                shutil.copyfile(HERE/path,work/path)
            run('replay.py',path=work)
            if (work/'results.json').read_bytes() != (HERE/'results.json').read_bytes():
                raise ValueError('long replay mismatch')
            print('matched results.json',flush=True)
    print('All selected checks passed.')


if __name__ == '__main__':
    main()
