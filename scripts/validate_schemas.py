#!/usr/bin/env python3
"""Full offline JSON Schema checks for the planning fixtures and response variants."""
from pathlib import Path
import argparse
import copy
import json
import sys

ROOT=Path(__file__).resolve().parents[1]

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--dependency-dir')
    args=parser.parse_args()
    if args.dependency_dir:sys.path.insert(0,args.dependency_dir)
    try:
        from jsonschema import Draft202012Validator, FormatChecker
        from referencing import Registry, Resource
    except ImportError as exc:
        raise SystemExit('Install requirements-planning.txt with the interpreter running this check; external dependency directories must match its Python ABI. No checks were run. '+str(exc))
    resources={p.name:json.loads(p.read_text()) for p in (ROOT/'specs').glob('*.schema.json')}
    registry=Registry().with_resources((name,Resource.from_contents(s)) for name,s in resources.items())
    checker=FormatChecker()
    assert 'date-time' in checker.checkers,'date-time validator unavailable'
    for s in resources.values():Draft202012Validator.check_schema(s)
    protocol=resources['protocol.schema.json']
    def validate(data,s):Draft202012Validator(s,registry=registry,format_checker=checker).validate(data)
    def definition(name):return {'$schema':protocol['$schema'],'$defs':protocol['$defs'],'$ref':'#/$defs/'+name}
    fixtures=[('requirements.json',resources['requirements.schema.json']),('snapshot.json',definition('Snapshot')),('event.json',definition('Event')),('agent-report.json',resources['agent-report.schema.json']),('check-profile.json',resources['check-profile.schema.json'])]
    for file,s in fixtures:validate(json.loads((ROOT/'specs/examples'/file).read_text()),s)
    errors=[]
    def reject(label,data,s):
        if not list(Draft202012Validator(s,registry=registry,format_checker=checker).iter_errors(data)):
            raise AssertionError('Negative control was accepted: '+label)
        errors.append(label)
    g=json.loads((ROOT/'specs/examples/requirements.json').read_text())
    bad=copy.deepcopy(g);bad['approved']=True;reject('unknown approval field',bad,resources['requirements.schema.json'])
    bad=copy.deepcopy(g);bad['schemaVersion']='0.1.0';reject('old schema version',bad,resources['requirements.schema.json'])
    bad=copy.deepcopy(g);bad['edges'][0]['type']='connected_to';reject('unsupported relation',bad,resources['requirements.schema.json'])
    event=json.loads((ROOT/'specs/examples/event.json').read_text());event['createdAt']='yesterday';reject('invalid datetime',event,definition('Event'))
    report=json.loads((ROOT/'specs/examples/agent-report.json').read_text());report['status']='READY_FOR_REVIEW';reject('review-ready report without source/evidence',report,resources['agent-report.schema.json'])
    report_fixture=json.loads((ROOT/'specs/examples/agent-report.json').read_text())
    for agent in protocol['$defs']['AgentReport']['properties']['agent']['enum']:
        candidate=copy.deepcopy(report_fixture);candidate['agent']=agent
        validate(candidate,resources['agent-report.schema.json'])
    commands=json.loads((ROOT/'specs/commands.json').read_text())['commands']
    def sample(s):
        if '$ref' in s:return sample(protocol['$defs'][s['$ref'].split('/')[-1]])
        if 'const' in s:return s['const']
        if 'enum' in s:return s['enum'][0]
        if 'anyOf' in s:return sample(s['anyOf'][0])
        kind=s.get('type')
        if isinstance(kind,list):kind=kind[0]
        if kind=='object':return {k:sample(v) for k,v in s['properties'].items() if k in s.get('required',[])}
        if kind=='array':return [sample(s['items']) for _ in range(s.get('minItems',0))]
        if kind=='integer':return s.get('minimum',0)
        if kind=='boolean':return False
        if kind=='null':return None
        if s.get('format')=='date-time':return '2026-09-06T00:00:00Z'
        pattern=s.get('pattern','')
        if '{64}' in pattern:return 'a'*64
        if '{40,64}' in pattern:return 'a'*40
        return 'synthetic'
    for cmd in commands:
        name=cmd['name'].replace('.','_')
        fail={'operation':cmd['name'],'requestId':'req.1','ok':False,'revision':0,'data':{},'error':{'code':'SETUP_REQUIRED','message':'Synthetic fixture','retryable':False,'details':[]}}
        validate(fail,definition('Result_'+name))
        success={**fail,'ok':True,'error':None,'data':sample(protocol['$defs']['Data_'+name])}
        validate(success,definition('Result_'+name))
        validate(sample(protocol['$defs']['Input_'+name]),definition('Input_'+name))
        invalid=copy.deepcopy(fail);invalid['ok']=True;invalid['error']=None;reject('success without typed data: '+cmd['name'],invalid,definition('Result_'+name))
        invalid=copy.deepcopy(success);invalid['data']['unexpected']=True;reject('unknown result field: '+cmd['name'],invalid,definition('Result_'+name))
    print(json.dumps({'scope':'PLANNING_SCHEMA_ONLY','schemas':len(resources),'agentReportIdentities':len(protocol['$defs']['AgentReport']['properties']['agent']['enum']),'validFixtures':len(fixtures),'typedRequests':len(commands),'typedSuccessResults':len(commands),'typedErrorResults':len(commands),'negativeControls':len(errors),'allPassed':True},indent=2))

if __name__=='__main__':main()
