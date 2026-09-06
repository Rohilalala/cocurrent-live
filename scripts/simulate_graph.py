#!/usr/bin/env python3
"""Offline planning reference, deliberately not the production context engine."""
from pathlib import Path
import copy
import hashlib
import json

ROOT = Path(__file__).resolve().parents[1]
RELATIONS = json.loads((ROOT / 'specs/relations.json').read_text())['relations']

def validate(graph, *, approval=True):
    errors = []
    nodes = {n['id']: n for n in graph['nodes']}
    if len(nodes) != len(graph['nodes']): errors.append('DUPLICATE_ID')
    if approval and not nodes: errors.append('EMPTY_GRAPH')
    sources = {s['id']: s for s in graph['sources']}
    if len(sources) != len(graph['sources']): errors.append('DUPLICATE_SOURCE')
    def safe(path):
        return not (path.startswith('/') or ':' in path or chr(92) in path or chr(0) in path or '..' in path.split('/'))
    for source in graph['sources']:
        if not safe(source['path']):
            errors.append('UNSAFE_SOURCE_PATH'); continue
        path = ROOT / source['path']
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != source['sha256']:
            errors.append('SOURCE_HASH_MISMATCH')
    for n in graph['nodes']:
        if any(not safe(p) for p in n['paths']): errors.append('UNSAFE_PATH')
        for field, kind in [('contractText','contract'),('checkProfileId','check'),('acceptanceText','acceptance')]:
            if n['kind'] == kind and not n['details'][field]: errors.append('MISSING_DETAIL')
    seen = set()
    outgoing = {}
    for e in graph['edges']:
        key = (e['from'],e['type'],e['to'])
        if key in seen: errors.append('DUPLICATE_EDGE')
        seen.add(key)
        if e['from'] == e['to']: errors.append('SELF_EDGE')
        if e['from'] not in nodes or e['to'] not in nodes:
            errors.append('DANGLING_EDGE'); continue
        rule = RELATIONS.get(e['type'])
        if not rule or nodes[e['from']]['kind'] not in rule['from'] or nodes[e['to']]['kind'] not in rule['to']:
            errors.append('EDGE_KIND')
        outgoing.setdefault((e['from'],e['type']),set()).add(e['to'])
    for record in graph['nodes'] + graph['edges']:
        for source_ref in record['sourceRefs']:
            sid, sep, anchor = source_ref.partition('#')
            if sid not in sources or not sep or not anchor:
                errors.append('SOURCE_REF'); continue
            sourcepath = sources[sid]['path']
            if safe(sourcepath):
                path = ROOT / sourcepath
                if not path.is_file() or anchor not in path.read_text(): errors.append('SOURCE_ANCHOR')
    for n in nodes.values():
        if n['kind'] == 'task':
            for rel in ['implements','affects']:
                if not outgoing.get((n['id'],rel)): errors.append('TASK_MAPPING')
        if n['kind'] == 'requirement' and n['priority'] == 'must' and not outgoing.get((n['id'],'accepted_by')):
            errors.append('MISSING_ACCEPTANCE')
        if n['kind'] == 'acceptance' and n['verification'] == 'automated' and not outgoing.get((n['id'],'verified_by')):
            errors.append('MISSING_CHECK')
    consumed={e['to'] for e in graph['edges'] if e['type']=='consumes'}
    provided={e['to'] for e in graph['edges'] if e['type']=='provides'}
    if consumed-provided: errors.append('MISSING_PROVIDER')
    color={}
    def visit(x):
        if color.get(x)==1: errors.append('TASK_CYCLE'); return
        if color.get(x)==2:return
        color[x]=1
        for y in sorted(outgoing.get((x,'depends_on'),())):visit(y)
        color[x]=2
    for n in sorted(nodes):visit(n)
    if set(graph['retiredIds']) & set(nodes):errors.append('LIVE_RETIRED_ID')
    if any(q['blocking'] for q in graph['openQuestions']) and approval:errors.append('BLOCKING_QUESTION')
    for item in graph['openQuestions']+graph['assumptions']:
        if set(item['affectedIds'])-set(nodes):errors.append('UNKNOWN_AFFECTED_ID')
    return sorted(set(errors))

def context(graph, task_ids, budget=24576):
    nodes={n['id']:n for n in graph['nodes']}
    if any(x not in nodes or nodes[x]['kind']!='task' for x in task_ids):
        raise ValueError('Unknown or non-task seed')
    mandatory=set(task_ids)
    mandatory.update(n['id'] for n in nodes.values() if n['kind']=='constraint' and 'global' in n['tags'])
    rules={'implements','affects','provides','consumes','governed_by','accepted_by','verified_by'}
    changed=True
    while changed:
        old=set(mandatory)
        for edge in graph['edges']:
            if edge['from'] in mandatory and edge['type'] in rules: mandatory.add(edge['to'])
        changed=old!=mandatory
    prerequisites=sorted({e['to'] for e in graph['edges'] if e['from'] in task_ids and e['type']=='depends_on'})
    rendered='\n'.join(nid+': '+json.dumps(nodes[nid],sort_keys=True,ensure_ascii=False,separators=(',',':')) for nid in sorted(mandatory))
    return {'mandatoryIds':sorted(mandatory),'prerequisiteTaskIds':prerequisites,'blocked':len(rendered.encode())>budget,'renderedContext':rendered,'bundleHash':hashlib.sha256(rendered.encode()).hexdigest()}

def impact(graph, changed_ids):
    affected=set(changed_ids)
    while True:
        previous=set(affected)
        for e in graph['edges']:
            if e['to'] in affected:affected.add(e['from'])
        if previous==affected:break
    return sorted(n['id'] for n in graph['nodes'] if n['kind']=='task' and n['id'] in affected)

def run():
    graph=json.loads((ROOT/'specs/examples/requirements.json').read_text())
    assert validate(graph)==[],validate(graph)
    front=context(graph,['task.ui']); back=context(graph,['task.api'])
    expected={'task.ui','req.email','cmp.ui','ctr.email','con.lead','ac.email','check.email'}
    assert set(front['mandatoryIds'])==expected
    assert 'ctr.email' in back['mandatoryIds']
    assert 'task.api' not in front['mandatoryIds']
    shuffled=copy.deepcopy(graph);shuffled['nodes'].reverse();shuffled['edges'].reverse()
    assert context(shuffled,['task.ui'])==front
    assert context(graph,['task.ui'],budget=20)['blocked']
    assert impact(graph,['ctr.email'])==['task.api','task.ui']
    cases=[]
    def bad(name,mutate,expected):
        g=copy.deepcopy(graph);mutate(g);actual=validate(g)
        assert expected in actual,(name,actual)
        cases.append({'case':name,'expectedDiagnostic':expected,'passed':True})
    bad('duplicate node',lambda g:g['nodes'].append(g['nodes'][0]),'DUPLICATE_ID')
    bad('dangling edge',lambda g:g['edges'][0].update(to='missing'),'DANGLING_EDGE')
    bad('wrong edge kind',lambda g:g['edges'][0].update(type='provides'),'EDGE_KIND')
    bad('missing provider',lambda g:g.update(edges=[e for e in g['edges'] if e['type']!='provides']),'MISSING_PROVIDER')
    bad('missing acceptance',lambda g:g.update(edges=[e for e in g['edges'] if e['type']!='accepted_by']),'MISSING_ACCEPTANCE')
    bad('missing automated check',lambda g:g.update(edges=[e for e in g['edges'] if e['type']!='verified_by']),'MISSING_CHECK')
    bad('unsafe path',lambda g:g['nodes'][1].update(paths=['../secret']),'UNSAFE_PATH')
    bad('backslash path',lambda g:g['nodes'][1].update(paths=['apps'+chr(92)+'secret']),'UNSAFE_PATH')
    bad('NUL path',lambda g:g['nodes'][1].update(paths=['apps/'+chr(0)+'secret']),'UNSAFE_PATH')
    bad('source mismatch',lambda g:g['sources'][0].update(sha256='0'*64),'SOURCE_HASH_MISMATCH')
    bad('blocking question',lambda g:g['openQuestions'].append({'id':'q.x','question':'Missing response','blocking':True,'affectedIds':['ctr.email']}),'BLOCKING_QUESTION')
    def cycle(g):
        for a,b in [('task.ui','task.api'),('task.api','task.ui')]:g['edges'].append({'from':a,'type':'depends_on','to':b,'rationale':'Synthetic negative case','sourceRefs':['src-account#ARCH-ACCOUNT']})
    bad('task ordering cycle',cycle,'TASK_CYCLE')
    return {'scope':'PLANNING_REFERENCE_ONLY','positiveAssertions':7,'negativeCases':cases,'frontendMandatoryIds':front['mandatoryIds'],'backendMandatoryIds':back['mandatoryIds'],'contractChangeImpacts':impact(graph,['ctr.email']),'notProven':['runtime engine','native context delivery','approval','distributed verification']}

if __name__=='__main__':
    print(json.dumps(run(),indent=2))
