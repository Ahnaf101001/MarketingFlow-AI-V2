import type {Catalog} from './orderReader.ts';
const P=(sku:string,name:string,price:number,names:string[],codes:string[]=[],x:any={})=>({sku,name,price,stock:999,unit:'piece' as const,bulk:true,names,codes,...x});
export const cat:Catalog={
'BEU-KS59':P('BEU-KS59','Beurer KS 59 Domestic Scale',2400,['domestic scale','scale','স্কেল'],['ks 59','কেএস 59','কে এস 59'],{brand:'beurer'}),
'BEU-KS32':P('BEU-KS32','Beurer KS 32 Kitchen Scale',1860,['kitchen scale','কিচেন স্কেল','scale','স্কেল'],['ks 32','কেএস 32','কে এস 32'],{brand:'beurer'}),
'POLO-NVY':P('POLO-NVY','Navy Polo Shirt',850,['polo','polo shirt','পোলো','পোলো শার্ট']),
'PANJ-CTN':P('PANJ-CTN','Cotton Panjabi',1450,['panjabi','পাঞ্জাবি']),
'MUG-CER':P('MUG-CER','Ceramic Mug',350,['mug','মগ'],[],{pack:24}),
'EGG-DSH':P('EGG-DSH','Deshi Egg',15,['egg','dim','ডিম'],[],{bulk:false}),
'RICE-CHG':P('RICE-CHG','Chinigura Rice',160,['rice','chal','চাল','চিনিগুঁড়া','চিনিগুঁড়া চাল'],[],{unit:'kg',bulk:false}),
'BTL-STL':P('BTL-STL','Steel Bottle',650,['bottle','বোতল','স্টিল বোতল']),
'SAREE-JMD':P('SAREE-JMD','Maroon Jamdani Saree',3200,['saree','sari','শাড়ি','জামদানি শাড়ি','মেরুন জামদানি শাড়ি'],[],{stock:6}),
};
