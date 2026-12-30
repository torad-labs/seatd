"""Keep each measured run separate from installed reference files and earlier reports."""
import os
from pathlib import Path
from viewer import here

def result_file(name):
    override=os.getenv('SEATD_BATCH_RESULTS')
    if not override:
        return here/name
    root=Path('/var/tmp')/('seatd-wire-review-'+str(os.getuid()))
    d=Path(override)
    if d.parent!=root or d.resolve()!=d or not d.name.startswith('batch-'):
        raise ValueError('private batch path required')
    for folder in (d,root):
        if folder.stat().st_uid!=os.getuid() or folder.stat().st_mode&0o077:
            raise ValueError('results must stay private')
    return d/name
