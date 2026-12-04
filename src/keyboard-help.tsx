import React from 'react';
export function CashierKeyboardHelp(){
 return <section className="cashier-access-help"><p>Use these shortcuts in the online Point of sale. Checkout must be ready and no other dialog may be open. On some keyboards, hold Fn with the function key.</p><table><thead><tr><th>KEY</th><th>ACTION</th></tr></thead><tbody>{[
  ['Ctrl+Shift+1 / F2','Focus medicine search / barcode scan'],
  ['Ctrl+Shift+2 / F4','Focus the first cart quantity'],
  ['Ctrl+Shift+3 / F6','Focus the customer account'],
  ['Ctrl+Shift+4 / F8','Focus the discount; current limits and approval rules still apply'],
  ['Ctrl+Shift+5 / F9','Review payment for a nonempty cart'],
  ['Ctrl+P / Command+P','Print the open saved receipt using the Print receipt action'],
  ['Escape','Close this workspace dialog when no operation is in progress'],
  ['Tab / Shift+Tab','Move between controls; an open dialog keeps focus inside']
 ].map(([key,description])=><tr key={key}><th scope="row"><kbd>{key}</kbd></th><td>{description}</td></tr>)}</tbody></table><p>Use the number row above the letters for Ctrl+Shift shortcuts. Confirm separately after reviewing payment to post the sale. Closing returns focus to your previous control or the workspace. Outside receipts, Ctrl+P keeps its browser behavior.</p></section>;
}
