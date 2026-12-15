export type FormularioIcao = {
  identificacao: string; regraVoo: 'I' | 'V' | 'Y' | 'Z'; tipoVoo: 'S' | 'N' | 'G' | 'M' | 'X'; numeroAeronaves: string
  tipoAeronave: string; esteira: '' | 'L' | 'M' | 'H' | 'J'; equipamento: string; adep: string; dataVoo: string; eobt: string
  velocidade: string; nivel: string; rota: string; ades: string; eet: string; alternado1: string; alternado2: string
  outrasInformacoes: string; autonomia: string; pessoasABordo: string; radioEmergencia: string; sobrevivencia: string
  coletes: string; botes: string; corAeronave: string; observacoes: string; piloto: string
  pilotoAnacCode?: string; copilotoAnacCode?: string
}
