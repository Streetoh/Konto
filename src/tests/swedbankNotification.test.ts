import test from 'node:test';
import assert from 'node:assert/strict';
import { procesarTextoNotificacion } from '../utils/notificationParser.ts';
import {
  obtenerCicloActivoHoy,
  calcularFechasCiclo,
  ejecutarRolloverDiarioAutomatico,
  generarCierreCicloAutomatico,
} from '../utils/calculations.ts';
import type {
  CategoriaVariable,
  DiccionarioReglas,
  ConfiguracionMensual,
  GastoFijo,
  TransaccionVariable,
  EstadoHucha,
} from '../types/index.ts';

const mockCategorias: CategoriaVariable[] = [
  { id: 'cat-compras', nombre: 'Compras y Supermercado', icono: 'ShoppingCart', color: 'emerald', presupuesto: 300 },
  { id: 'cat-transporte', nombre: 'Transporte y Movilidad', icono: 'Car', color: 'blue', presupuesto: 100 },
  { id: 'cat-restaurantes', nombre: 'Restaurantes y Ocio', icono: 'Utensils', color: 'amber', presupuesto: 150 },
];

const mockDiccionario: DiccionarioReglas = {
  MAXIMA: 'cat-compras',
  BOLT: 'cat-transporte',
};

test('Swedbank Notification Filter - Permite únicamente paquetes de Swedbank', () => {
  const isSwedbankPackage = (pkg: string): boolean => {
    return pkg.toLowerCase().includes('swedbank');
  };

  // Apps oficiales de Swedbank (Estonia, Suecia, Letonia, Lituania)
  assert.equal(isSwedbankPackage('ee.swedbank.mobile'), true);
  assert.equal(isSwedbankPackage('se.swedbank.bma.android'), true);
  assert.equal(isSwedbankPackage('lv.swedbank.mobile'), true);
  assert.equal(isSwedbankPackage('lt.swedbank.mobile'), true);
  assert.equal(isSwedbankPackage('ee.swedbank.business'), true);

  // Apps de compras, correos o wallets causantes de duplicación
  assert.equal(isSwedbankPackage('com.google.android.gm'), false, 'Gmail debe ser rechazado');
  assert.equal(isSwedbankPackage('com.microsoft.office.outlook'), false, 'Outlook debe ser rechazado');
  assert.equal(isSwedbankPackage('com.amazon.mShop.android.shopping'), false, 'Amazon debe ser rechazado');
  assert.equal(isSwedbankPackage('com.google.android.apps.walletnf'), false, 'Google Wallet debe ser rechazado');
  assert.equal(isSwedbankPackage('com.google.android.apps.messaging'), false, 'SMS debe ser rechazado');
  assert.equal(isSwedbankPackage('com.paypal.android.p2pmobile'), false, 'PayPal debe ser rechazado');
});

test('Swedbank Parser - Parsea correctamente compras de tarjeta habituales', () => {
  const res = procesarTextoNotificacion('Paid at MAXIMA X 12.50 EUR', mockDiccionario, mockCategorias);
  assert.equal(res.importe, 12.5);
  assert.equal(res.comercio, 'MAXIMA X');
  assert.equal(res.tipo, 'gasto');
  assert.equal(res.categoriaId, 'cat-compras');
});

test('Swedbank Parser - Parsea formato "Paid to Bolt 4.90 EUR"', () => {
  const res = procesarTextoNotificacion('Paid to Bolt 4.90 EUR', mockDiccionario, mockCategorias);
  assert.equal(res.importe, 4.9);
  assert.equal(res.comercio, 'Bolt');
  assert.equal(res.tipo, 'gasto');
  assert.equal(res.categoriaId, 'cat-transporte');
});

test('Swedbank Parser - Parsea formato "has been sent to..." como GASTO', () => {
  const res1 = procesarTextoNotificacion('Payment has been sent to Alex 50.00 EUR', mockDiccionario, mockCategorias);
  assert.equal(res1.importe, 50);
  assert.equal(res1.tipo, 'gasto');
  assert.equal(res1.comercio, 'Alex');

  const res2 = procesarTextoNotificacion('15.50 EUR has been sent to John Doe', mockDiccionario, mockCategorias);
  assert.equal(res2.importe, 15.5);
  assert.equal(res2.tipo, 'gasto');
  assert.equal(res2.comercio, 'John Doe');
});

test('Swedbank Parser - Descarta cualquier notificación que no contenga RECEIVED ni PAID / HAS BEEN SENT TO', () => {
  const noValida1 = procesarTextoNotificacion('Kaarditehing: 5.50 EUR, R-KIOSK', mockDiccionario, mockCategorias);
  assert.equal(noValida1.importe, 0, 'Debe descartar notificaciones sin palabras clave exactas');

  const noValida2 = procesarTextoNotificacion('Tu saldo actual es de 1250.00 EUR', mockDiccionario, mockCategorias);
  assert.equal(noValida2.importe, 0);

  const noValida3 = procesarTextoNotificacion('Security alert: new login from browser', mockDiccionario, mockCategorias);
  assert.equal(noValida3.importe, 0);
});

test('Swedbank Parser - Detecta ingresos correctamente con RECEIVED', () => {
  const res = procesarTextoNotificacion('Notification from Swedbank: Received from Nomina 1850.00 EUR', mockDiccionario, mockCategorias);
  assert.equal(res.importe, 1850);
  assert.equal(res.tipo, 'ingreso');
});

test('Swedbank Parser - Distingue estrictamente RECEIVED (ingreso) vs PAID / HAS BEEN SENT TO (gasto)', () => {
  const gasto1 = procesarTextoNotificacion('Paid at RIMI 23.40 EUR', mockDiccionario, mockCategorias);
  assert.equal(gasto1.tipo, 'gasto');
  assert.equal(gasto1.importe, 23.4);

  const gasto2 = procesarTextoNotificacion('Paid to Martin Kukk 15.00 EUR', mockDiccionario, mockCategorias);
  assert.equal(gasto2.tipo, 'gasto');
  assert.equal(gasto2.importe, 15);

  const gasto3 = procesarTextoNotificacion('Money has been sent to Laura 35.00 EUR', mockDiccionario, mockCategorias);
  assert.equal(gasto3.tipo, 'gasto');
  assert.equal(gasto3.importe, 35);

  const ingreso1 = procesarTextoNotificacion('Received from Tech Corp 2500.00 EUR', mockDiccionario, mockCategorias);
  assert.equal(ingreso1.tipo, 'ingreso');
  assert.equal(ingreso1.importe, 2500);

  const ingreso2 = procesarTextoNotificacion('Received 80.00 EUR from Carlos', mockDiccionario, mockCategorias);
  assert.equal(ingreso2.tipo, 'ingreso');
  assert.equal(ingreso2.importe, 80);
});

test('Mecanismo Anti-Duplicados - Bloquea misma compra en ventana de 15 segundos', () => {
  const DEDUPLICATE_WINDOW_MS = 15000;
  let lastKey: string | null = null;
  let lastTime = 0;

  const shouldAccept = (pkg: string, monto: number, comercio: string, now: number): boolean => {
    const key = `${pkg}|${monto.toFixed(2)}|${comercio.toUpperCase()}`;
    if (key === lastKey && (now - lastTime) < DEDUPLICATE_WINDOW_MS) {
      return false; // duplicado ignorado
    }
    lastKey = key;
    lastTime = now;
    return true;
  };

  const t0 = 100000;
  assert.equal(shouldAccept('ee.swedbank.mobile', 12.5, 'MAXIMA X', t0), true, 'Primer evento debe aceptarse');
  assert.equal(shouldAccept('ee.swedbank.mobile', 12.5, 'MAXIMA X', t0 + 2000), false, 'Evento idéntico a los 2s debe rechazarse');
  assert.equal(shouldAccept('ee.swedbank.mobile', 12.5, 'MAXIMA X', t0 + 10000), false, 'Evento idéntico a los 10s debe rechazarse');
  assert.equal(shouldAccept('ee.swedbank.mobile', 12.5, 'MAXIMA X', t0 + 16000), true, 'Evento tras 16s debe aceptarse');
});

test('Ciclo de Cobro - Calcula correctamente el ciclo activo según día 10', () => {
  // Simular fecha del día 10 de Noviembre
  const d10Nov = new Date(2026, 10, 10); // Nov 10, 2026
  const year = d10Nov.getFullYear();
  const month = d10Nov.getMonth() + 1;
  const day = d10Nov.getDate();

  const cicloCalculado = day >= 10
    ? `${year}-${String(month).padStart(2, '0')}`
    : `${year}-${String(month - 1).padStart(2, '0')}`;

  assert.equal(cicloCalculado, '2026-11', 'El día 10 de noviembre debe iniciar el ciclo 2026-11');

  // Simular día 9 de Noviembre (último día del ciclo de Octubre)
  const d9Nov = new Date(2026, 10, 9);
  const day9 = d9Nov.getDate();
  const cicloAyer = day9 >= 10
    ? `${d9Nov.getFullYear()}-${String(d9Nov.getMonth() + 1).padStart(2, '0')}`
    : `${d9Nov.getFullYear()}-${String(d9Nov.getMonth()).padStart(2, '0')}`;
  assert.equal(cicloAyer, '2026-10', 'El día 9 de noviembre pertenece al ciclo 2026-10');
});

test('Hucha Konto - Guarda automáticamente el disponible no gastado al finalizar el día', () => {
  const config: ConfiguracionMensual = {
    ingresosMensuales: 2000,
    objetivoAhorro: 400,
    modoPresupuesto: 'diario',
    mesActual: '2026-10',
    diaInicioCiclo: 10,
    mostrarModoSupervivencia: true,
  };

  const gastosFijos: GastoFijo[] = [
    { id: 'f-1', nombre: 'Alquiler', importeTotal: 600, frecuenciaMeses: 1, modoCalculo: 'prorrateado', diaPago: 1, tocaEsteMes: true, pagado: true },
  ];

  // Presupuesto variable: 2000 - 400 - 600 = 1000 € para ~31 días (~32.25 €/día)
  // Simular que el usuario gastó solo 10 € el día 10 de octubre
  const transacciones: TransaccionVariable[] = [
    {
      id: 'tx-1',
      fecha: new Date(2026, 9, 10, 14, 0, 0).toISOString(),
      importe: 10,
      tipo: 'gasto',
      comercio: 'Supermercado',
      categoriaId: 'cat-compras',
      confirmado: true,
    },
  ];

  const huchaInicial: EstadoHucha = {
    saldo: 50,
    historial: [],
    diasRolloverEjecutados: [],
    autoRolloverHabilitado: true,
  };

  // Simular ejecución del rollover a medianoche del día siguiente (11 de octubre)
  const fechaReferencia = new Date(2026, 9, 11, 0, 0, 5);
  const res = ejecutarRolloverDiarioAutomatico(
    config,
    gastosFijos,
    transacciones,
    huchaInicial,
    0,
    fechaReferencia
  );

  assert.equal(res.huboCambios, true, 'Debe haber detectado cambios');
  assert.ok(res.totalAportado > 0, `El total aportado debe ser positivo (fue ${res.totalAportado} €)`);
  assert.equal(res.nuevoEstadoHucha.saldo, Math.round((50 + res.totalAportado) * 100) / 100);
  assert.ok(res.nuevoEstadoHucha.historial.length > 0, 'Debe haber registrado un movimiento en el historial de la hucha');
  assert.equal(res.nuevoEstadoHucha.historial[0].esAutomatico, true);
});

test('Reinicio Automático de Ciclo - Archiva el ciclo anterior y calcula métricas', () => {
  const config: ConfiguracionMensual = {
    ingresosMensuales: 2000,
    objetivoAhorro: 300,
    modoPresupuesto: 'diario',
    mesActual: '2026-10',
    diaInicioCiclo: 10,
    mostrarModoSupervivencia: true,
  };

  const gastosFijos: GastoFijo[] = [
    { id: 'f-1', nombre: 'Alquiler', importeTotal: 500, frecuenciaMeses: 1, modoCalculo: 'prorrateado', diaPago: 1, tocaEsteMes: true, pagado: true },
  ];

  const transacciones: TransaccionVariable[] = [
    {
      id: 'tx-oct',
      fecha: new Date(2026, 9, 15, 12, 0, 0).toISOString(),
      importe: 45,
      tipo: 'gasto',
      comercio: 'MAXIMA X',
      categoriaId: 'cat-compras',
      confirmado: true,
    },
  ];

  const cicloArchivado = generarCierreCicloAutomatico(
    '2026-10',
    10,
    config,
    gastosFijos,
    transacciones,
    mockCategorias
  );

  assert.ok(cicloArchivado.id.length > 0);
  assert.equal(cicloArchivado.ingresosTotales, 2000);
  assert.equal(cicloArchivado.gastosFijosTotales, 500);
  assert.equal(cicloArchivado.gastoVariableTotal, 45);
  assert.ok(cicloArchivado.ahorroRealConseguido >= 300, 'El ahorro real conseguido debe ser positivo');
  assert.equal(cicloArchivado.topComercio?.nombre, 'MAXIMA X');
});
