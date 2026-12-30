"""Open the existing, previously authorised private fixture. No shared launcher or personal display."""
import ctypes,os,re,json,select,subprocess,sys,time,signal
from pathlib import Path
from batch_verify import expect

def start(r,lookup=False):
    from batch_ui import Display
    # An assigned prepared instance is mandatory. Never select a working profile by name.
    expect(r.parent==Path('/var/tmp')/('seatd-wire-review-'+str(os.getuid())) and r.resolve()==r and r.name.startswith('graphic-') and r.stat().st_uid==os.getuid() and not r.stat().st_mode&0o077,'private fixture required')
    meta=r/'x.json'
    old=json.loads(meta.read_bytes())
    for process in Path('/proc').glob('[0-9]*'):
        try:
            if (process/'comm').read_text().strip()=='Xvfb' and old['XAUTHORITY'].encode() in (process/'cmdline').read_bytes().split(b'\0'):return None
        except OSError:pass
    wrapper=(r/'wrapper').read_text()
    expect('gem-helium' in wrapper and 'gem-4-neon' not in wrapper and 'multi.sock' in wrapper,'inactive model guard')
    watch=ctypes.CDLL(None)
    fd=watch.inotify_init1(os.O_NONBLOCK|os.O_CLOEXEC)
    expect(fd>=0 and watch.inotify_add_watch(fd,bytes(r),8)>=0,'missing private event subscription')
    from batch_lookup import private_launcher
    entry=private_launcher(r) if lookup else [sys.executable,'-B',str(r/'start.py')]
    child=subprocess.Popen(entry,cwd=r,start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    pidfd=os.pidfd_open(child.pid)
    try:
        deadline=time.monotonic()+35
        # File events only. Never attach to the physical display during startup.
        while (meta.read_bytes() and json.loads(meta.read_bytes())==old) or not meta.read_bytes() or not Path(json.loads(meta.read_bytes())['XAUTHORITY']).is_file():
            fds,_,_=select.select([fd,pidfd],[],[],max(0,deadline-time.monotonic()))
            expect(fd in fds and pidfd not in fds,'private display unavailable')
            os.read(fd,65536)
        x=json.loads(meta.read_bytes())
        expect(Path(x['XAUTHORITY']).resolve().is_relative_to(r/'tmp') and re.fullmatch(r':\d+',x['DISPLAY']) and x['DISPLAY']!=os.getenv('DISPLAY'),'invalid display')
        env={k:x[k] for k in ['XAUTHORITY','DISPLAY']};env['PATH']='/usr/bin:/bin'
        # Electron's private profile lifecycle writes precede painting.
        # X property subscriptions can miss a transition during WM startup.
        expect(watch.inotify_add_watch(fd,bytes(r/'config/Claude-3p'),2|8|256)>=0,'missing private profile')
        def occupied():
            for p in Path('/proc').glob('[0-9]*'):
                try:
                    if (p/'comm').read_text().strip()=='claude-desktop' and (p/'cwd').readlink()==r/'work' and os.path.samefile(p/'root/etc/claude-code/managed-settings.json',r/'managed.json'):return True
                except OSError:pass
            return False
        while not occupied():
            fds=select.select([fd,pidfd],[],[],max(0,deadline-time.monotonic()))[0]
            expect(fd in fds and pidfd not in fds,'private app failed to start')
            os.read(fd,65536)
        return child
    except BaseException:
        retire(child,r)
        raise
    finally:
        os.close(pidfd);os.close(fd)
def retire(child,r):
    if not child:return
    # Only the newly created process group. As a last resort, terminate its own
    # contained X server, never a process by name or user-wide display number.
    if child.poll() is None:
        fd=os.pidfd_open(child.pid)
        try:
            if not select.select([fd],[],[],4)[0] and child.poll() is None and os.getpgid(child.pid)==child.pid:
                os.killpg(child.pid,signal.SIGTERM)
        finally:os.close(fd)
    child.wait()
