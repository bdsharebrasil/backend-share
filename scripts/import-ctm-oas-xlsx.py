#!/usr/bin/env python3
"""Gera SQL idempotente para importar histórico OAS Excel para Cloudflare D1.

Uso: python3 scripts/import-ctm-oas-xlsx.py arquivo.xlsx --aircraft-id UUID --out /tmp/ctm-import.sql
Dependência: openpyxl. O arquivo-fonte não é copiado para o repositório.
"""
from __future__ import annotations
import argparse, datetime as dt, hashlib, json, re, uuid
from pathlib import Path
import openpyxl

NAMESPACE = uuid.UUID('7938099f-46c5-4f98-a795-8f5c955d34b1')
IMPORT_NAMESPACE = uuid.UUID('bd09334b-a46b-49e7-b2e0-e4d16014997f')

def norm(value):
    if value is None: return None
    if isinstance(value, dt.timedelta): return str(value)
    if isinstance(value, (dt.datetime, dt.date)): return value.isoformat()
    if isinstance(value, dt.time): return value.isoformat()
    if isinstance(value, float) and value.is_integer(): return int(value)
    return value

def sql(value):
    if value is None: return 'NULL'
    if isinstance(value, bool): return '1' if value else '0'
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if isinstance(value, float) and (value != value or abs(value) == float('inf')): return 'NULL'
        return repr(value)
    return "'" + str(value).replace("'", "''") + "'"

def date_iso(v):
    if isinstance(v, (dt.datetime, dt.date)): return v.strftime('%Y-%m-%d')
    s = str(v or '').strip()
    if re.fullmatch(r'\d{4}-\d{2}-\d{2}', s): return s
    return None

def numeric(v):
    if isinstance(v, (int,float)) and not isinstance(v,bool): return float(v)
    if isinstance(v,str):
        s=v.strip().replace('R$','').replace(' ','')
        if s.startswith('='): return None
        if ',' in s and '.' in s: s=s.replace('.','').replace(',','.')
        elif ',' in s: s=s.replace(',','.')
        try: return float(s)
        except ValueError: return None
    return None

def slug(value):
    return str(value or '').strip().casefold()

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('workbook', type=Path)
    ap.add_argument('--aircraft-id', required=True)
    ap.add_argument('--out', type=Path, required=True)
    ap.add_argument('--imported-by', default='importacao_planilha_ctm')
    args=ap.parse_args()
    content=args.workbook.read_bytes(); digest=hashlib.sha256(content).hexdigest()
    import_id=str(uuid.uuid5(IMPORT_NAMESPACE,digest))
    wb=openpyxl.load_workbook(args.workbook,data_only=False,read_only=True)
    inserts=[]; orders=[]; service_rows=[]; part_rows=[]; flight_rows=[]; sheet_rows=[]
    for sheet in wb.worksheets:
        # Rows and columns are retained exactly as entered, including formula text and blanks.
        raw=[
          [row_number,[norm(cell.value) for cell in row]]
          for row_number,row in enumerate(sheet.iter_rows(),start=1)
          if any(cell.value is not None for cell in row)
        ]
        original={
          'sheet':sheet.title,'max_row':sheet.max_row,'max_column':sheet.max_column,
          'cells':raw
        }
        sheet_json=json.dumps(original,ensure_ascii=False,separators=(',',':'))
        order_id=str(uuid.uuid5(NAMESPACE,args.aircraft_id+':'+sheet.title))
        oas_num=sheet['E5'].value
        number=re.sub(r'^N[ºo]\s*','',str(oas_num or '').strip(),flags=re.I)
        def cell(coord): return sheet[coord].value
        entry=date_iso(cell('C12')); exit=date_iso(cell('C13'))
        maintenance_type=str(cell('C8') or '').strip().upper() or 'OUTRO'
        # Preserve the original category and all ambiguous/non-modeled fields in the source snapshot.
        period=cell('C9'); objective=cell('C10'); hours=numeric(cell('C7'))
        oas_id=order_id
        service_items=[]; parts_items=[]
        for r in range(8,27):
            desc=cell(f'H{r}'); amount=numeric(cell(f'K{r}') )
            vendor=cell(f'I{r}'); period_item=cell(f'J{r}'); doc=cell(f'L{r}')
            if desc is None and cell(f'K{r}') is None: continue
            if slug(desc)=='total': continue
            service_items.append((r,desc,vendor,period_item,amount,doc))
        for r in range(29,52):
            desc=cell(f'H{r}'); amount=numeric(cell(f'K{r}'))
            vendor=cell(f'I{r}'); period_item=cell(f'J{r}'); doc=cell(f'L{r}')
            if desc is None and cell(f'K{r}') is None: continue
            if slug(desc)=='total': continue
            parts_items.append((r,desc,vendor,period_item,amount,doc))
        service_total=sum((x[4] or 0) for x in service_items)
        parts_total=sum((x[4] or 0) for x in parts_items)
        # Vendor is deliberately not guessed at OAS level: individual rows retain their own vendors.
        # The historical source has no explicit responsible person or technical signature; leave those blank.
        # Build from columns actually present in the existing D1 schema.
        # D1 OAS has no maintained_by or source file FK; reference fields below are legacy-compatible.
        colvals={
          'id':oas_id,'aeronave_id':args.aircraft_id,'numero':number,'objetivo':objective,
          'tipo_manutencao':maintenance_type,'data_entrada':entry,'data_saida':exit,
          'relatorio_voo_de':date_iso(cell('C15')),'relatorio_voo_ate':date_iso(cell('E15')),
          'status':'concluida' if exit else 'em_andamento','tipo_rateio':'percentual',
          'total_mao_obra':service_total,'total_pecas':parts_total,
          'total_geral':service_total+parts_total,'total_valor_os':service_total+parts_total,
          'periodo':str(period).strip() if period is not None else None,
          'observacoes':f"Importado da aba {sheet.title} em {args.workbook.name}; SHA-256 {digest}. Dados originais completos preservados.",
          'horas_celula':hours,'dias_previstos':numeric(cell('C11')),
          'dias_efetivos':(dt.date.fromisoformat(exit)-dt.date.fromisoformat(entry)).days if entry and exit else None,
          'os_oficina':str(cell('E6')).strip() if cell('E6') not in (None,'') else None
        }
        ordercols=list(colvals)
        orders.append(f"INSERT OR IGNORE INTO ctm_ordem_acompanhamento_servico ({','.join(ordercols)}) VALUES ({','.join(sql(colvals[k]) for k in ordercols)});")
        sheet_rows.append((str(uuid.uuid5(IMPORT_NAMESPACE,digest+':sheet:'+sheet.title)),import_id,order_id,sheet.title,sheet_json))
        for r,desc,vendor,item_period,amount,doc in service_items:
            sid=str(uuid.uuid5(NAMESPACE,f'{args.aircraft_id}:{sheet.title}:service:{r}'))
            notes=json.dumps({'periodo':norm(item_period),'linha_excel':r,'aba':sheet.title,'valor_original':norm(cell(f'K{r}'))},ensure_ascii=False,separators=(',',':'))
            service_rows.append((sid,oas_id,str(desc or '').strip(),str(vendor or '').strip() or None,str(doc or '').strip() or None,amount if amount is not None else 0,notes))
        for r,desc,vendor,item_period,amount,doc in parts_items:
            pid=str(uuid.uuid5(NAMESPACE,f'{args.aircraft_id}:{sheet.title}:part:{r}'))
            notes=json.dumps({'periodo':norm(item_period),'linha_excel':r,'aba':sheet.title,'valor_original':norm(cell(f'K{r}'))},ensure_ascii=False,separators=(',',':'))
            # A data da troca não é informada pela planilha; não inferi-la da saída da oficina.
            part_rows.append((pid,oas_id,str(desc or '').strip(),str(vendor or '').strip() or None,amount if amount is not None else 0,str(doc or '').strip() or None,None,notes))
        for r in range(18,32):
            month=cell(f'B{r}')
            vals_month=[cell(f'C{r}'),cell(f'D{r}'),cell(f'E{r}')]
            if month is None and all(v is None for v in vals_month): continue
            if slug(month)=='total': continue
            fid=str(uuid.uuid5(NAMESPACE,f'{args.aircraft_id}:{sheet.title}:flight:{r}'))
            flight_rows.append((fid,oas_id,args.aircraft_id,str(month or '').strip() or f'linha {r}',*[None if v is None else str(norm(v)) for v in vals_month],sheet.title,r))
    metadata=(import_id,args.aircraft_id,args.workbook.name,digest,args.imported_by,len(wb.sheetnames),len(orders),len(service_rows),len(part_rows),len(flight_rows))
    inserts.append('INSERT OR IGNORE INTO ctm_importacao_planilha (id,aeronave_id,nome_arquivo,sha256,importado_por,quantidade_abas,quantidade_ordens,quantidade_servicos,quantidade_pecas,quantidade_linhas_voo) VALUES ('+','.join(sql(v) for v in metadata)+');')
    inserts.extend(orders)
    inserts.append('INSERT OR IGNORE INTO ctm_historico(modulo,registro_id,aeronave_id,versao,acao,autor,motivo,posterior) SELECT \'oas\',id,aeronave_id,1,\'IMPORTAR\',\'importacao_planilha_ctm\',\'Importação inicial do histórico verdadeiro da planilha '+args.workbook.name.replace("'","''")+'\',observacoes FROM ctm_ordem_acompanhamento_servico WHERE aeronave_id='+sql(args.aircraft_id)+' AND id IN ('+','.join(sql(str(uuid.uuid5(NAMESPACE,args.aircraft_id+':'+s.title))) for s in wb.worksheets)+') AND NOT EXISTS (SELECT 1 FROM ctm_historico h WHERE h.modulo=\'oas\' AND h.registro_id=ctm_ordem_acompanhamento_servico.id);')
    def multi(table,cols,rows):
        if not rows:return
        chunk_size=3 if table=='ctm_importacao_planilha_abas' else 35
        for start in range(0,len(rows),chunk_size):
            chunk=rows[start:start+chunk_size]
            inserts.append(f"INSERT OR IGNORE INTO {table} ({','.join(cols)}) VALUES "+','.join('('+','.join(sql(v) for v in row)+')' for row in chunk)+';')
    multi('ctm_oas_servicos',['id','ordem_servico_id','descricao','oficina_nome','numero_nota_fiscal','valor','observacoes'],service_rows)
    # Legacy parts table FK points to an OAS; no quantity/date is invented beyond 1 and source data.
    multi('ctm_pecas_trocadas',['id','ordem_servico_id','descricao','fornecedor','valor_total','numero_nota_fiscal','data_troca','observacoes'],part_rows)
    multi('ctm_oas_horas_voadas_mensais',['id','ordem_servico_id','aeronave_id','periodo','valor_carvalima','valor_watt','valor_manutencao_testes','fonte_aba','linha_fonte'],flight_rows)
    multi('ctm_importacao_planilha_abas',['id','importacao_id','ordem_servico_id','nome_aba','conteudo_fonte_json'],sheet_rows)
    args.out.write_text('\n'.join(inserts)+'\n',encoding='utf-8')
    print(json.dumps({'sha256':digest,'import_id':import_id,'aircraft_id':args.aircraft_id,'sheets':len(wb.sheetnames),'orders':len(orders),'services':len(service_rows),'parts':len(part_rows),'monthly_flight_rows':len(flight_rows),'sql_file':str(args.out),'sql_bytes':args.out.stat().st_size},ensure_ascii=False))
if __name__=='__main__': main()
