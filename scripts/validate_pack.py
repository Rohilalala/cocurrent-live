#!/usr/bin/env python3
"""Offline structural validation. No network, file mutation or product claims."""
from pathlib import Path
import json
import re
import sys

ROOT=Path(__file__).resolve().parents[1]
AGENTS=['aditya','aditya-jee','aditya-2','satyam','priyanshu','aayush']

def main():
    errors=[]
    files=[p for p in ROOT.rglob('*') if p.is_file() and not any(part in {'.git','node_modules','.venv-planning','__pycache__','.cocurrent-local'} for part in p.relative_to(ROOT).parts)]
    for p in files:
        if p.suffix=='.json':
            try:json.loads(p.read_text())
            except (ValueError,UnicodeError) as e:errors.append(str(p.relative_to(ROOT))+': '+str(e))
        if p.suffix=='.md':
            for target in re.findall(r'\]\(([^)]+)\)',p.read_text()):
                target=target.strip('<>').split('#')[0]
                if not target or '://' in target or target.startswith('mailto:'):continue
                if not (p.parent/target).exists():errors.append('Broken link '+str(p.relative_to(ROOT))+' -> '+target)
    required=['START-HERE.md','CLAUDE.md','docs/PRD.md','docs/GRAPH-IMPORT.md','docs/CONTEXT-ENGINE.md','docs/COMMANDS.md','docs/SNAPSHOTS.md','docs/VERIFICATION.md','specs/requirements.schema.json','prompts/PM-CONVERT.md','coordination/WORKTREES.md','skills/build-workflow/SKILL.md']
    for path in required:
        if not (ROOT/path).is_file():errors.append('Missing '+path)
    tickets=json.loads((ROOT/'coordination/BACKLOG.json').read_text())['tickets']
    if len(tickets)!=18 or len({x['id'] for x in tickets})!=18:errors.append('Expected 18 unique tickets')
    for aid in AGENTS:
        for wave in range(3):
            path=ROOT/f'prompts/{aid}-W{wave}.md'
            text=path.read_text()
            if len(text.split())<1200:errors.append('Prompt lacks required depth: '+path.name)
            task=next(t for t in tickets if t['agent']==aid and t['wave']==wave)
            if task['id'] not in text:errors.append('Prompt/ticket mismatch '+path.name)
            for marker in ['First-session procedure','Checkpoint, limits and final return','Product memory you must retain','Your owned work and exclusions']:
                if marker not in text:errors.append('Missing prompt section '+marker)
        for name in ['MEMORY.md','STATUS.json','JOURNAL.md']:
            if not (ROOT/f'coordination/agents/{aid}/{name}').is_file():errors.append('Missing memory '+aid+'/'+name)
    commands=json.loads((ROOT/'specs/commands.json').read_text())['commands']
    api=json.loads((ROOT/'specs/openapi.json').read_text())
    defs=json.loads((ROOT/'specs/protocol.schema.json').read_text())['$defs']
    for c in commands:
        op=c['name'];name=op.replace('.','_')
        if '/v1/operations/'+op not in api['paths']:errors.append('Missing API '+op)
        for prefix in ['Input_','Result_','Data_']:
            if prefix+name not in defs:errors.append('Missing schema '+prefix+name)
    if len({c['mcpTool'] for c in commands})!=len(commands):errors.append('Duplicate MCP tool')
    state=json.loads((ROOT/'coordination/STATE.json').read_text())
    if len({state['agents'][a]['machineGroup'] for a in ['aditya','aditya-jee','aditya-2']})!=1:errors.append('Shared laptop topology mismatch')
    for directory in [p for p in ROOT.iterdir() if p.is_dir() and not p.name.startswith('.') and p.name != 'node_modules']:
        if not (directory/'AGENTS.md').is_file():errors.append('Missing top-level guide '+directory.name)
    result={'scope':'PLANNING_STRUCTURE_ONLY','files':len(files),'agents':len(AGENTS),'tickets':len(tickets),'commands':len(commands),'errors':errors,'allPassed':not errors}
    print(json.dumps(result,indent=2))
    return 1 if errors else 0

if __name__=='__main__':sys.exit(main())
