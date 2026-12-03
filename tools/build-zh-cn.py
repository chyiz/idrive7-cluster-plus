"""Build the Chinese variant against the project's pinned App Kit submodule."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT=Path(__file__).resolve().parents[1]

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app')
    parser.add_argument('--output',type=Path,default=ROOT/'dist/zh-CN')
    args=parser.parse_args()
    catalog=ROOT/'localization'/(args.app+'.zh-CN.json')
    if not catalog.is_file() or '/' in args.app or '\\' in args.app:
        parser.error('Unknown translated app')
    vendor=ROOT/'vendor/cauliflowermossgrape-idrive7-apps'
    if not (vendor/'kit/tools/build.py').is_file():
        parser.error('Initialize the repository’s App Kit submodule first')
    with tempfile.TemporaryDirectory(prefix='mgu-zh-cn-') as temp:
        stage=Path(temp)
        for relative in ('kit','apps/redline','apps/cluster_themes'):
            source=vendor/relative
            if source.is_dir():
                shutil.copytree(source,stage/relative,ignore=shutil.ignore_patterns('__pycache__'))
        shutil.copytree(ROOT/'apps'/args.app,stage/'apps'/args.app)
        for name in ('shared','node_modules'):
            if (ROOT/name).is_dir():
                shutil.copytree(ROOT/name,stage/name)
        locale=stage/'kit/runtime/locales/zh-CN.json'
        words=json.loads(locale.read_bytes()) if locale.is_file() else {}
        words.update(json.loads(catalog.read_bytes()))
        locale.parent.mkdir(parents=True,exist_ok=True)
        locale.write_text(json.dumps(words,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
        font_dir=stage/'kit/runtime/fonts'
        for name in ('cjk.json','OFL-NotoSansSC.txt'):
            shutil.copyfile(ROOT/'localization/fonts'/name,font_dir/name)
        sdk=stage/'oap-sdk'
        if (ROOT/'oap-sdk/index.js').is_file():
            shutil.copytree(ROOT/'oap-sdk',sdk)
        else:
            sdk.mkdir()
            (sdk/'index.js').write_text('// Build-time SDK stand-in.\n',encoding='utf-8')
            (sdk/'package.json').write_text('{"name":"oap-sdk","version":"0.0.0"}\n',encoding='utf-8')
        destination=args.output.resolve()
        destination.mkdir(parents=True,exist_ok=True)
        build=stage/'kit/tools/build.py'
        subprocess.run([sys.executable,str(build),'--language','zh-CN','--stub-sdk',args.app],
                       cwd=stage,check=True,timeout=180)
        for pkg in (stage/'dist').glob(args.app+'@*.tgz'):
            shutil.copyfile(pkg,destination/pkg.name)
            print(destination/pkg.name)

if __name__=='__main__':
    main()
