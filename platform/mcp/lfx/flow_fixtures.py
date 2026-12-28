"""原生流程数据夹具，供 pytest 和 HTTP 集成验证共用。"""

def node(cls, identity, code=None, output=False, **values):
    code = code or f"from hep_lfx import {cls.__name__} as BaseComponent\nclass {cls.__name__}(BaseComponent):\n pass\n"
    native = cls(_code=code).to_frontend_node()["data"]["node"]
    for name, value in values.items():
        native["template"][name]["value"] = value
    native["is_output"] = output
    return {"id": identity, "position": {"x": 0, "y": 0}, "data": {"id": identity, "type": cls.__name__, "node": native}}


def custom(identity, body, *, outputs=None, is_list=False, output=False):
    output_declaration = outputs or '[Output(name="result",method="build")]'
    source = ('from hep_lfx import HepComponent, payload, current_run, callback\n'
              'from lfx.io import DataInput, Output\nfrom lfx.schema import Data\n'
              'import asyncio\nclass TestComponent(HepComponent):\n'
              f' inputs=[DataInput(name="value",is_list={is_list},required=True)]\n'
              f' outputs={output_declaration}\n' + body)
    namespace = {}
    exec(source, namespace)
    return node(namespace["TestComponent"], identity, source, output=output)


def edge(source, target, port="result"):
    return {"source": source, "target": target, "data": {
        "sourceHandle": {"id": source, "name": port, "dataType": "Data", "output_types": ["Data"]},
        "targetHandle": {"id": target, "fieldName": "value", "inputTypes": ["Data"], "type": "DataInput"}}}


def flow(nodes, edges):
    return {"data": {"nodes": nodes, "edges": edges}}
