// Fictional, local-only examples. A fresh page always starts unchecked or empty.
const en = location.pathname.includes('/en/');
const isOrder = location.pathname.endsWith('/orders.html');
const t = (zh, english) => en ? english : zh;
const get = selector => document.querySelector(selector);
const money = value => '¥ ' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const row = (label, value) => `<div class="row"><span class="subtle">${label}</span><b>${value}</b></div>`;
const symbol = path => `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const check = symbol('M21 12a9 9 0 1 1-18 0a9 9 0 1 1 18 0M8 12l3 3 5-6');
const passed = message => `<div class="success">${check}<strong>${message}</strong></div>`;
const paper = 'M5 3h14v18H5zM9 3v18M12 7h4';
const monitor = 'M2 4h20v13H2zM12 17v4M8 21h8';
const keys = 'M2 6h20v12H2zM6 10h.1M10 10h.1M14 10h.1M18 10h.1M8 14h8';
const pen = 'M5 15 16 4l4 4L9 19l-5 1zM13 7l4 4';
const mouse = 'M5 10a7 7 0 0 1 14 0v4a7 7 0 0 1-14 0zM12 7v3';
const info = symbol('M21 12a9 9 0 1 1-18 0a9 9 0 1 1 18 0M12 11v5M12 7.7v.2');
document.documentElement.lang = t('zh-CN', 'en');
get('#name').textContent = t('云杉采购', 'Spruce');
get('#orders').textContent = t('订单复核', 'Order review');
get('#form').textContent = t('采购申请', 'Purchase request');
get('#demo').textContent = t('本地演示', 'Local demo');
const current = get(isOrder ? '#orders' : '#form');
current.setAttribute('aria-current', 'page');
document.title = get('h1').textContent = current.textContent;
get('footer').innerHTML = info + t('仅使用示例数据，所有操作都在本页完成。', 'Sample data only. All changes stay on this page.');

function showOrders() {
  const rows = [
    [41, t('便携键盘', 'Compact keyboard'), keys, 3, 720],
    [42, t('外接显示器', 'Monitor'), monitor, 2, 1280],
    [43, t('绘图笔', 'Drawing pen'), pen, 4, 432],
    [44, t('无线鼠标', 'Wireless mouse'), mouse, 6, 594],
    [45, t('方格笔记本', 'Grid notebook'), paper, 8, 144],
  ];
  const order = id => t('订单 ', 'Order ') + id;
  const columns = ['', t('订单号', 'Order'), t('物品', 'Item'), t('数量', 'Qty'), t('金额', 'Amount')];
  get('article').innerHTML = `
    <div class="row"><h2>${t('待复核订单', 'Pending review')}</h2><span class="subtle">${t('共 5 笔', '5 orders')}</span></div>
    <table>
      <thead><tr>${columns.map(title => `<th>${title}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(([id, name, icon, quantity, total], i) => `
        <tr>
          <td><input type="checkbox" value="${i}" aria-label="${t('选择', 'Select ')}${order(id)}"></td>
          <td>${order(id)}</td>
          <td><div class="item"><i>${symbol(icon)}</i>${name}</div></td>
          <td>${quantity}</td><td>${money(total)}</td>
        </tr>`).join('')}</tbody>
    </table>`;
  function onSelect() {
    const items = Array.from(document.querySelectorAll('input:checked'), input => rows[Number(input.value)]);
    get('aside').innerHTML = `
      <h2>${t('复核清单', 'Review summary')}</h2>
      <div class="overline subtle">${t('已选金额', 'Selected amount')}</div>
      <strong class="amount">${money(items.reduce((sum, item) => sum + item[4], 0))}</strong>
      ${row(t('已选订单', 'Orders selected'), items.length)}
      ${row(t('物品总数', 'Total units'), items.reduce((sum, item) => sum + item[3], 0))}
      ${items.length === 1 ? row(t('订单号', 'Order'), order(items[0][0])) : ''}
      ${items.length ? passed(t('已选中 ', 'Selected ') + items.length + t(' 笔订单', items.length === 1 ? ' order' : ' orders')) : ''}`;
  }
  get('table').addEventListener('change', onSelect);
  onSelect();
}

function showForm() {
  const fields = [
    [t('项目名称', 'Project name'), 'project'],
    [t('采购物品', 'Item name'), 'item'],
    [t('数量', 'Quantity'), 'quantity'],
    [t('单价（元）', 'Unit price (CNY)'), 'price'],
  ];
  get('article').innerHTML = `
    <div class="row"><h2>${t('申请明细', 'Request details')}</h2><span class="draft">${t('草稿', 'Draft')}</span></div>
    <form>
      ${fields.map(([label, name], i) => `
        <label>${label}<input required name="${name}" ${i < 2 ? 'maxlength="60"' : 'type="number" min="1" max="99999"'}></label>`).join('')}
      <button>${check}${t('检查申请', 'Check request')}</button>
    </form>`;
  const form = get('form');
  function update(valid) {
    const { quantity, price } = Object.fromEntries(new FormData(form));
    get('aside').innerHTML = `
      <h2>${t('预算明细', 'Budget summary')}</h2>
      <div class="overline subtle">${t('预计总额', 'Estimated total')}</div>
      <strong class="amount">${money(Number(quantity) * Number(price))}</strong>
      ${row(t('采购数量', 'Units'), Number(quantity))}
      ${row(t('单价', 'Unit price'), money(Number(price)))}
      ${row(t('提交状态', 'Request status'), t('未提交', 'Not submitted'))}
      ${valid ? passed(t('申请校验通过', 'Request validated')) : ''}`;
  }
  form.addEventListener('input', () => update(false));
  form.addEventListener('submit', event => {
    event.preventDefault();
    update(true);
  });
  update(false);
}

if (isOrder) showOrders();
else showForm();
