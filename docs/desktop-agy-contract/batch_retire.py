"""Remove only defunct registrations from verified disposable GUI instances.

The private display can close its launcher before the translator's finally block.
Keep evidence, conversation data and journals. Never follow a plugin symlink.
"""
import os,re,json
from pathlib import Path
from batch_verify import expect

def retire_relays(display,stores):
    expect(display.resolve()==display and display.parent==Path('/var/tmp')/('seatd-wire-review-'+str(os.getuid()))
           and display.name.startswith('graphic-') and display.stat().st_uid==os.getuid() and
           not display.stat().st_mode&0o077 and not (display/'multi.sock').exists(),'display still open or not private')
    roots=set()
    for store in stores:
        expect(re.fullmatch('[a-f0-9]{10}',store),'not a fixture address')
        root=display/'instances'/store
        if not root.exists():continue
        expect(root.resolve()==root and root.stat().st_uid==os.getuid() and not root.stat().st_mode&0o077 and
               (root/'tmp').resolve()==root/'tmp' and (root/'agy').resolve()==root/'agy','not a disposable instance')
        roots.add(root)
    attached=set()
    for process in Path('/proc').glob('[0-9]*'):
        try:
            info=(process/'root/tmp').stat()
            attached.add((info.st_dev,info.st_ino))
        except OSError:continue
    count=0
    for root in roots:
        tmp=root/'tmp'
        if not tmp.is_dir() or (tmp.stat().st_dev,tmp.stat().st_ino) in attached:continue
        for item in tmp.glob('seatd-pipe-mcp-*'):
            if not re.fullmatch(r'seatd-pipe-mcp-[a-f0-9-]{36}',item.name) or item.resolve()!=item:continue
            if item.stat().st_uid!=os.getuid() or item.stat().st_mode&0o077:continue
            files=item/'.agents'
            if files.resolve()!=files or not files.is_dir() or not (item/'owner.json').is_file():continue
            if set(f.name for f in files.iterdir())!={'mcp_config.json'}:continue
            config=files/'mcp_config.json'
            if config.is_symlink() or not config.is_file():continue
            for plugin in ('ccd','seatd-desktop'):
                folder=root/'agy'/plugin
                link=folder/'mcp_config.json'
                marker=folder/'plugin.json'
                if folder.resolve()!=folder or not link.is_symlink():continue
                if link.readlink()!=Path('/tmp')/item.name/'.agents/mcp_config.json':continue
                if marker.is_file() and not marker.is_symlink() and marker.read_bytes()==json.dumps({'name':plugin},separators=(',',':')).encode():
                    marker.unlink()
                link.unlink()
            config.unlink()
            count+=1
    return count
