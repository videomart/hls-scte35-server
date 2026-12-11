# Pendências

## Designação dos links das aplicações acessórias do tvplay-web (anotada em 2026-12-11)

Definir como serão designados/configurados os links das aplicações acessórias do
tvplay-web exibidas no menu "Aplicações" do painel admin (ex.: Administração,
Playout etc.): quais aplicações entram, nomes exibidos, URLs por instalação/cliente
e como isso se encaixa no subdomínio por cliente (XY1234.dominio).

Estado atual: o menu lê `PLAYOUT_URL`/`PLAYOUT_NAME` e `APP_LINKS="Nome|url;Nome2|url2"`
do ambiente (commit 9c256f7). Em produção só o Playout está definido
(`https://vps2.tvtupi.com.br/playout`). O CRM nunca deve aparecer no painel do cliente.

## Outras pendências conhecidas

- Documento da rotina de novo cliente (ID aleatório XY1234, 2 letras do nome) e
  `provision.sh --id/--domain`.
- Fase 5 e teste real de enlace SRT instável.
