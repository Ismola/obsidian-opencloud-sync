/** Deterministic, uneven folder layout resembling a large personal vault. */
export function vaultPaths(count:number):string[] {
  const seen=new Set<string>();
  return Array.from({length:count},(_,i)=>{
    const group=Math.floor(i/100),slot=i%100;let folder='';
    if(slot>=5&&slot<15)folder='00 Entrada';
    else if(slot>=15&&slot<35)folder=`40 Diario/${2010+group%17}/${String(1+Math.floor(group/17)%12).padStart(2,'0')}`;
    else if(slot>=35&&slot<65) {
      const project=group%60;
      folder=`10 Proyectos/Cliente ${project%6}/${2018+project%8}/Proyecto ${project} — revisión/${['Planificación','Reuniones','Investigación','Diseño & decisiones','Entregas','Seguimiento'][slot%6]}/${String(1+Math.floor(group/60)%12).padStart(2,'0')}`;
    } else if(slot>=65&&slot<80)folder=`20 Áreas/${['Salud','Finanzas','Aprendizaje','Familia','Homelab'][slot%5]}/Tema ${group%24}/${slot%2?'Referencias':'Notas'}`;
    else if(slot>=80&&slot<90)folder=`30 Recursos/${['Libros','Artículos','Cursos','Ideas','Recetas'][slot%5]}/Colección ${group%30}`;
    else if(slot>=90&&slot<98) {
      const depth=slot-90;
      folder=`80 Archivo/${2000+group%20}/Importación antigua`+Array.from({length:depth},(_,n)=>`/Nivel ${n+1}`).join('');
    } else if(slot>=98)folder='00 Entrada/Por revisar';
    const extension=i%5?'md':'txt';const stem=i%25===0?'Índice':`Nota ${i} — ${i%3?'resumen':'qué aprendí'}`;
    let path=(folder?folder+'/':'')+stem+'.'+extension;let suffix=1;
    while(seen.has(path))path=(folder?folder+'/':'')+stem+' '+(++suffix)+'.'+extension;
    seen.add(path);return path;
  });
}
export function vaultBody(index:number,paths:string[]):string {
  const linked=paths[(index*13+7)%paths.length]!;
  const text=['Nota breve. ','Decisiones, contexto y tareas pendientes. ','Referencia archivada para la próxima revisión. '][index%3]!;
  return `---\ntags: [prueba, tema-${index%12}]\n---\n# Nota ${index}\n\n[[${linked}]]\n`+
    (index%4===0?'![[90 Adjuntos/Imágenes/imagen-'+index%200+'.png]]\n':'')+
    text.repeat(index%1000===0?400:5+index%35);
}
